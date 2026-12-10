// Tes integrasi: pengerasan rute persetujuan lamaran (approvals) di api/routes/approval.ts: idempoten, tidak percaya isian klien, edit surat, kedaluwarsa, dan race insert.
// Jenis: integrasi ringan; Fastify dijalankan di memori lewat `app.inject` dengan database palsu FakeDb (tests/helpers/fakeDb.ts). Jalan: `npx tsx --test tests/gel8-approval-hardening.test.ts`.
// Konsep: `app.inject` = request HTTP palsu tanpa jaringan (padanan `postJson`/`patchJson` Laravel feature test). `guard.checkActionRateLimit` diganti stub agar batas laju tidak ikut diuji di tes yang bukan tentang itu.
// Konsep: idempoten = request yang sama dikirim dua kali menghasilkan satu baris saja, bukan dua (mencegah klik ganda atau dua tab membuat dua persetujuan).
import { test } from 'node:test'  // test dari node:test: satu kasus uji
import assert from 'node:assert/strict'  // assert strict (===)
import Fastify from 'fastify'  // Fastify: framework HTTP backend; di sini hanya dipakai untuk membangun server uji
import { FakeDb } from './helpers/fakeDb.js'  // FakeDb: database tiruan di memori (padanan SQLite in-memory + factory)
import { approvalRoutes } from '../api/routes/approval.js'  // rute persetujuan yang diuji
import { AiAccessError } from '../services/ai-guard.service.js'  // AiAccessError: error bertipe (status, kode, pesan) yang dilempar penjaga akses/kuota

const U1 = '11111111-1111-4111-8111-111111111111'  // id user uji
const J1 = '22222222-2222-4222-8222-222222222222'  // id lowongan
const A1 = '33333333-3333-4333-8333-333333333333'  // id lamaran
const APR1 = '44444444-4444-4444-8444-444444444444'  // id persetujuan

// Perilaku: POST /api/approvals wajib job_id dan idempoten; dua kali kirim untuk lowongan yang sama mengembalikan baris pending yang sama.
// Dicegah: klik ganda atau dua tab membuat dua persetujuan untuk satu lowongan sehingga pengguna harus menyetujui dua kali.
test('E2E-05: POST /api/approvals wajib job_id dan idempoten untuk pending per (user_id, job_id)', async () => {
  // FakeDb awal: satu lowongan, satu lamaran draf, tabel persetujuan kosong.
  const db = new FakeDb({
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Test', visibility: 'public' }],  // lowongan publik uji
    ai_applications: [{ id: A1, user_id: U1, job_id: J1, cover_letter: 'Draf awal.' }],  // lamaran AI dengan draf surat awal
    approval_requests: [],  // belum ada persetujuan
  })

  const app = Fastify()  // server Fastify kosong
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // hook auth palsu: semua request dianggap dari user U1
  await app.register(approvalRoutes, {  // daftarkan rute approvals memakai FakeDb dan guard stub
    prefix: '/api/approvals',  // awalan rute persetujuan
    db,  // database palsu
    guard: { checkActionRateLimit: async () => {} },  // guard palsu: batas laju selalu lolos
  })

  // Kasus 1: job_id hanya spasi.
  const missingJob = await app.inject({
    method: 'POST',  // permintaan POST buat persetujuan
    url: '/api/approvals',  // alamat rute
    payload: { job_id: '   ', job_title: 'Backend Engineer', company: 'PT Test', platform: 'greenhouse' },  // payload tanpa job_id berarti
  })
  assert.equal(missingJob.statusCode, 400)  // harapan: 400
  assert.equal(missingJob.json().code, 'job_id_required')  // harapan: kode error job_id_required

  // Kasus 2: permintaan pertama yang sah.
  const first = await app.inject({
    method: 'POST',  // permintaan pertama
    url: '/api/approvals',
    payload: {  // isi persetujuan pertama
      job_id: J1,  // lowongan
      application_id: A1,  // lamaran
      job_title: 'Backend Engineer',
      company: 'PT Test',
      platform: 'greenhouse',  // platform ATS
      cover_letter: 'Surat pertama.',  // surat pertama
    },
  })
  assert.equal(first.statusCode, 200)  // harapan: 200 (dibuat)
  const firstBody = first.json()  // simpan isi balasan untuk dibandingkan
  assert.equal(db.tables.approval_requests.length, 1)  // harapan: satu baris approval_requests terbuat

  // Permintaan kedua untuk lowongan yang sama saat pending aktif harus mengembalikan baris yang sama.
  // Kasus 3: permintaan kedua dengan isi berbeda untuk lowongan yang sama.
  const second = await app.inject({
    method: 'POST',  // permintaan kedua untuk lowongan yang sama
    url: '/api/approvals',
    payload: {
      job_id: J1,
      application_id: A1,
      job_title: 'Backend Engineer',
      company: 'PT Test',
      platform: 'greenhouse',
      cover_letter: 'Surat kedua.',  // surat kedua
    },
  })
  assert.equal(second.statusCode, 200)  // harapan: tetap 200
  assert.equal(second.json().id, firstBody.id)  // harapan: id sama dengan yang pertama (baris yang sama dikembalikan)
  assert.equal(db.tables.approval_requests.length, 1)  // harapan: tabel tetap berisi satu baris
  await app.close()  // tutup server
})

// Perilaku: isian "answers" dari klien tidak boleh menyuntik confidence=1 atau needs_review=false, dan batas laju tetap dipanggil.
// Dicegah: klien yang nakal mengirim jawaban "sudah yakin 100%" sehingga review manusia dilewati (human-in-the-loop dibypass).
test('E2E-05: client answers tidak boleh melewati rate limit atau menyuntikkan confidence=1 dan needs_review=false', async () => {
  const db = new FakeDb({  // database palsu tanpa lamaran
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Test', visibility: 'public' }],
    approval_requests: [],
  })

  let rateCalls = 0  // penghitung panggilan guard laju
  const app = Fastify()  // aplikasi Fastify
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // pengguna login palsu U1
  await app.register(approvalRoutes, {  // daftarkan rute persetujuan
    prefix: '/api/approvals',  // awalan
    db,
    guard: {  // penjaga laju tiruan
      checkActionRateLimit: async () => {  // guard yang menghitung berapa kali dipanggil
        rateCalls += 1  // tambah penghitung
      },
    },
  })

  const res = await app.inject({  // kirim permintaan tanpa application_id
    method: 'POST',
    url: '/api/approvals',
    payload: {  // isi permintaan
      job_id: J1,
      job_title: 'Backend Engineer',
      company: 'PT Test',
      platform: 'greenhouse',
      answers: [{ question: 'Nama', answer: 'Budi', confidence: 1, needs_review: false, source: 'rule' }],  // jawaban klien yang mengklaim confidence 1, needs_review false, dan source 'rule'
    },
  })
  assert.equal(res.statusCode, 200)  // harapan: 200
  assert.equal(rateCalls, 1)  // harapan: batas laju dicek tepat 1 kali
  const savedAnswer = res.json().answers[0]  // ambil jawaban yang disimpan server
  assert.equal(savedAnswer.needs_review, true)  // harapan: server memaksa needs_review=true
  assert.ok(savedAnswer.confidence <= 0.5)  // harapan: confidence dipotong ke 0,5 atau kurang
  assert.equal(savedAnswer.source, 'default')  // harapan: source diganti 'default' (klien tidak boleh mengaku 'rule')
  await app.close()  // tutup server

  // Skenario kedua: guard melempar 429 (laju terlampaui) walau klien mengirim answers.
  // Simulasi rate limit terlampaui bahkan ketika answers dikirim klien
  const limitedApp = Fastify()  // server kedua
  limitedApp.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // hook auth palsu
  await limitedApp.register(approvalRoutes, {  // daftarkan rute dengan guard yang menolak
    prefix: '/api/approvals',  // awalan rute
    db: new FakeDb({  // database palsu baru
      jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Test', visibility: 'public' }],
      approval_requests: [],
    }),
    guard: {  // penjaga laju tiruan
      checkActionRateLimit: async () => {  // guard menolak: melempar AiAccessError 429
        throw new AiAccessError(429, 'rate_limited', 'Terlalu sering mencoba', { retryAfterSec: 30 })  // error 429 dengan kode rate_limited dan retryAfterSec 30
      },
    },
  })
  const blocked = await limitedApp.inject({  // kirim request yang sama
    method: 'POST',  // kirim permintaan dengan jawaban formulir
    url: '/api/approvals',
    payload: {  // isi permintaan
      job_id: J1,
      job_title: 'Backend Engineer',
      company: 'PT Test',
      platform: 'greenhouse',
      answers: [{ question: 'Nama', answer: 'Budi', confidence: 1, needs_review: false }],  // klien mencoba menyuntik confidence=1 dan needs_review=false
    },
  })
  assert.equal(blocked.statusCode, 429)  // harapan: 429 (diblokir)
  await limitedApp.close()  // tutup server kedua
})

// Perilaku: PATCH cover-letter menyinkronkan surat ke approval pending dan lamaran terkait, tetapi menolak bila sudah bukan pending.
// Dicegah: surat diubah setelah disetujui sehingga yang terkirim berbeda dari yang dilihat pengguna.
test('E2E-04: PATCH /api/approvals/:id/cover-letter menyinkronkan surat di pending approval & menolak non-pending', async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString()  // waktu kedaluwarsa satu jam ke depan (masih aktif)
  // FakeDb awal: satu lamaran dan satu persetujuan pending milik U1.
  const db = new FakeDb({
    ai_applications: [{ id: A1, user_id: U1, job_id: J1, cover_letter: 'Surat lama' }],  // lamaran dengan surat lama
    approval_requests: [  // persetujuan pending milik U1
      { id: APR1, user_id: U1, application_id: A1, job_id: J1, status: 'pending', expires_at: future, cover_letter: 'Surat lama' },
    ],
  })

  const app = Fastify()  // aplikasi Fastify
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // pengguna login palsu U1
  await app.register(approvalRoutes, {  // daftarkan rute persetujuan
    prefix: '/api/approvals',
    db,
    guard: { checkActionRateLimit: async () => {} },  // penjaga laju longgar
  })

  // Kasus 1: surat kosong (hanya spasi).
  const empty = await app.inject({
    method: 'PATCH',  // PATCH ubah surat lamaran
    url: `/api/approvals/${APR1}/cover-letter`,
    payload: { cover_letter: '   ' },  // surat kosong (spasi saja)
  })
  assert.equal(empty.statusCode, 400)  // harapan: 400

  // Kasus 2: surat valid.
  const ok = await app.inject({
    method: 'PATCH',  // PATCH surat sah
    url: `/api/approvals/${APR1}/cover-letter`,
    payload: { cover_letter: 'Surat lamaran hasil tulis ulang.' },  // isi surat baru
  })
  assert.equal(ok.statusCode, 200)  // harapan: 200
  assert.equal(db.tables.approval_requests[0].cover_letter, 'Surat lamaran hasil tulis ulang.')  // harapan: surat di approval_requests berubah
  assert.equal(db.tables.ai_applications[0].cover_letter, 'Surat lamaran hasil tulis ulang.')  // harapan: surat di ai_applications ikut berubah (sinkron)

  // Bila status sudah berubah menjadi approved, tidak boleh diedit lagi lewat endpoint ini
  db.tables.approval_requests[0].status = 'approved'  // ubah status secara langsung di FakeDb menjadi approved
  // Kasus 3: edit setelah approved.
  const conflict = await app.inject({
    method: 'PATCH',  // PATCH sesudah kedaluwarsa
    url: `/api/approvals/${APR1}/cover-letter`,
    payload: { cover_letter: 'Terlambat ubah' },  // surat terlambat
  })
  assert.equal(conflict.statusCode, 409)  // harapan: 409 (konflik status)
  await app.close()  // tutup server
})

const U2 ='55555555-5555-4555-8555-555555555555'  // id user kedua
const APR2 = '66666666-6666-4666-8666-666666666666'  // id persetujuan kedua

/** Aplikasi uji: pengguna diambil dari header `x-test-user` (bawaan U1) agar satu db dipakai dua pengguna. */
// Helper: membangun server yang user-nya dibaca dari header x-test-user sehingga satu db dipakai dua user.
async function buildAsHeaderUser(db: FakeDb) {
  const app = Fastify()  // aplikasi Fastify untuk pembantu
  app.addHook('preHandler', async (req: any) => { req.user = { id: String(req.headers['x-test-user'] ?? U1) } })  // hook: user diambil dari header (default U1)
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, guard: { checkActionRateLimit: async () => {} } })  // daftarkan rute dengan db yang diberikan
  return app  // kembalikan aplikasi
}

// Perilaku: edit surat hanya oleh pemilik; approval kedaluwarsa dan surat lebih dari 25.000 karakter ditolak; status selain pending ditolak.
// Dicegah: user lain menyunting surat orang lain, atau menyunting sesuatu yang sudah tidak berlaku.
test('E2E-04: PATCH /api/approvals/:id/cover-letter hanya untuk pemilik, menolak kedaluwarsa dan surat terlalu panjang', async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString()  // satu jam ke depan
  const past = new Date(Date.now() - 3_600_000).toISOString()  // satu jam ke belakang (sudah lewat)
  // FakeDb awal: APR1 aktif milik U1, APR2 pending tetapi sudah kedaluwarsa.
  const db = new FakeDb({
    ai_applications: [{ id: A1, user_id: U1, job_id: J1, cover_letter: 'Surat lama' }],  // lamaran milik U1
    approval_requests: [  // dua persetujuan
      { id: APR1, user_id: U1, application_id: A1, job_id: J1, status: 'pending', expires_at: future, cover_letter: 'Surat lama' },  // persetujuan U1 yang masih berlaku
      { id: APR2, user_id: U1, application_id: null, job_id: J1, status: 'pending', expires_at: past, cover_letter: 'Surat kedaluwarsa' },  // persetujuan yang sudah kedaluwarsa
    ],
  })
  const app = await buildAsHeaderUser(db)  // server dengan user dari header

  // Pengguna lain tidak boleh menyunting, dan jawabannya sama dengan id yang tidak ada (tidak membocorkan keberadaan).
  // Kasus 1: U2 mencoba mengedit milik U1.
  const other = await app.inject({
    method: 'PATCH',  // PATCH oleh pengguna lain
    url: `/api/approvals/${APR1}/cover-letter`,
    headers: { 'x-test-user': U2 },  // header menyamar sebagai U2
    payload: { cover_letter: 'Surat penyusup' },  // surat penyusup
  })
  assert.equal(other.statusCode, 404)  // harapan: 404 (tidak membocorkan keberadaan data)
  assert.equal(db.tables.approval_requests[0].cover_letter, 'Surat lama')  // harapan: surat tetap 'Surat lama' di approval
  assert.equal(db.tables.ai_applications[0].cover_letter, 'Surat lama')  // harapan: surat di lamaran juga tidak berubah

  // Persetujuan yang sudah lewat masa berlaku tidak bisa disunting meski statusnya masih pending.
  // Kasus 2: approval kedaluwarsa walau status pending.
  const expired = await app.inject({
    method: 'PATCH',  // PATCH persetujuan kedaluwarsa
    url: `/api/approvals/${APR2}/cover-letter`,
    payload: { cover_letter: 'Terlambat' },  // surat terlambat
  })
  assert.equal(expired.statusCode, 410)  // harapan: 410 (Gone)
  assert.equal(db.tables.approval_requests[1].cover_letter, 'Surat kedaluwarsa')  // harapan: isi surat tidak berubah

  // Batas 25.000 karakter, dan id yang bukan UUID ditolak 400 oleh hook rute.
  // Kasus 3: surat terlalu panjang.
  const tooLong = await app.inject({
    method: 'PATCH',  // PATCH persetujuan U1
    url: `/api/approvals/${APR1}/cover-letter`,
    payload: { cover_letter: 'a'.repeat(25_001) },  // 25.001 karakter 'a' (satu di atas batas)
  })
  assert.equal(tooLong.statusCode, 400)  // harapan: 400
  assert.equal(tooLong.json().code, 'cover_letter_too_long')  // harapan: kode cover_letter_too_long
  const badId = await app.inject({ method: 'PATCH', url: '/api/approvals/bukan-uuid/cover-letter', payload: { cover_letter: 'x' } })  // id bukan UUID ditolak oleh hook rute
  assert.equal(badId.statusCode, 400)  // harapan: 400

  // Status selain pending (rejected) ditolak 409.
  db.tables.approval_requests[0].status = 'rejected'  // ubah status menjadi rejected
  // Kasus 4: edit setelah ditolak.
  const rejected = await app.inject({
    method: 'PATCH',  // PATCH sesudah ditolak
    url: `/api/approvals/${APR1}/cover-letter`,
    payload: { cover_letter: 'Setelah ditolak' },  // surat setelah ditolak
  })
  assert.equal(rejected.statusCode, 409)  // harapan: 409
  await app.close()  // tutup server
})

// Perilaku: idempotensi pending berlaku per user, dan persetujuan kedaluwarsa tidak dikembalikan.
// Dicegah: user B menerima baris milik user A, atau baris basi yang sudah tidak bisa disetujui.
test('E2E-05: idempotensi pending hanya berlaku per pengguna dan tidak mengembalikan persetujuan yang kedaluwarsa', async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString()  // waktu depan (masih berlaku)
  const past = new Date(Date.now() - 3_600_000).toISOString()  // waktu lampau (kedaluwarsa)
  // FakeDb awal: U1 punya pending aktif, U2 hanya punya pending yang sudah kedaluwarsa, untuk lowongan yang sama.
  const db = new FakeDb({
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Test', visibility: 'public' }],  // lowongan publik
    approval_requests: [  // dua persetujuan lintas pengguna
      { id: APR1, user_id: U1, job_id: J1, status: 'pending', expires_at: future, cover_letter: 'Milik U1' },  // milik U1, masih berlaku
      { id: APR2, user_id: U2, job_id: J1, status: 'pending', expires_at: past, cover_letter: 'Milik U2, sudah kedaluwarsa' },  // milik U2, kedaluwarsa
    ],
  })
  const app = await buildAsHeaderUser(db)  // server dengan user dari header
  const payload = { job_id: J1, job_title: 'Backend Engineer', company: 'PT Test', platform: 'greenhouse', cover_letter: 'Surat baru.' }  // payload yang dipakai bersama kedua user

  // U2 hanya punya persetujuan kedaluwarsa dan U1 punya yang aktif: U2 harus mendapat baris baru, bukan baris U1 atau U2 lama.
  const u2 = await app.inject({ method: 'POST', url: '/api/approvals', headers: { 'x-test-user': U2 }, payload })  // U2 mengajukan
  assert.equal(u2.statusCode, 200)  // harapan: 200
  const created = u2.json()  // simpan balasan
  assert.notEqual(created.id, APR1)  // harapan: bukan baris U1
  assert.notEqual(created.id, APR2)  // harapan: bukan baris kedaluwarsa U2
  assert.equal(created.user_id, U2)  // harapan: baris baru milik U2
  assert.equal(db.tables.approval_requests.length, 3)  // harapan: total 3 baris (2 lama + 1 baru)

  // U1 mengajukan lagi: baris aktifnya sendiri dikembalikan, tidak ada baris baru.
  const u1 = await app.inject({ method: 'POST', url: '/api/approvals', payload })  // U1 mengajukan lagi
  assert.equal(u1.statusCode, 200)  // harapan: 200
  assert.equal(u1.json().id, APR1)  // harapan: baris aktif U1 yang lama dikembalikan
  assert.equal(db.tables.approval_requests.length, 3)  // harapan: tidak ada baris tambahan
  await app.close()  // tutup server
})

// Perilaku: bila insert bentrok indeks unik (kode Postgres 23505, dua tab balapan), rute membaca ulang baris pending pemenang dan menjawab 200, dan skrip SQL DRAFT indeks unik tersedia.
// Dicegah: pengguna melihat error 500 padahal persetujuannya sebenarnya sudah dibuat tab lain.
test('Gelombang 10 (1a/1b): error 23505 saat race insert POST /api/approvals membaca ulang baris pending dengan 200 & DRAFT SQL siap', async () => {
  const { readFileSync } = await import('node:fs')  // impor dinamis fs untuk membaca file SQL
  const { resolve } = await import('node:path')  // resolve menyusun path absolut
  // Baris pemenang: persetujuan pending yang dibuat tab pertama.
  const winningRow = {
    id: APR1,  // baris persetujuan pemenang dari tab pertama
    user_id: U1,
    job_id: J1,
    application_id: A1,
    job_title: 'Backend Engineer',
    company: 'PT Test',
    platform: 'greenhouse',
    cover_letter: 'Surat pemenang dari tab pertama.',  // surat pemenang
    answers: [],
    status: 'pending',
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),  // masih berlaku sejam
    created_at: new Date().toISOString(),
  }

  let selectPhase = 0  // penghitung berapa kali query select dijalankan
  // Database palsu per tabel: jobs dan ai_applications jawaban tetap; approval_requests meniru race (insert gagal 23505).
  const raceDb: any = {
    from(table: string) {  // database tiruan balapan dua tab
      if (table === 'jobs') {  // tabel jobs: rantai query palsu
        const b: any = {  // tiruan tabel persetujuan
          select() { return b },  // select berantai
          eq() { return b },  // eq berantai
          maybeSingle: async () => ({ data: { id: J1, visibility: 'public', created_by: null }, error: null }),  // maybeSingle: lowongan publik
        }
        return b
      }
      if (table === 'ai_applications') {  // tabel ai_applications
        const b: any = {
          select() { return b },
          eq() { return b },
          maybeSingle: async () => ({ data: { id: A1, cover_letter: 'Draf awal.' }, error: null }),  // maybeSingle: lamaran draf
        }
        return b
      }
      if (table === 'approval_requests') {  // tabel approval_requests
        let mode: 'select' | 'insert' = 'select'  // mode terakhir: select atau insert
        const b: any = {  // tiruan tabel persetujuan saat insert
          select() { return b },
          eq() { return b },
          gt() { return b },
          order() { return b },
          limit() { return b },
          insert() {  // insert dipanggil: ganti mode
            mode = 'insert'  // mode insert
            return {
              select: async () => ({  // insert gagal: kode 23505 (unique violation)
                data: null,
                error: {
                  code: '23505',  // kode galat unik 23505
                  message: 'duplicate key value violates unique constraint "approval_requests_one_pending_per_job"',  // pesan mirip Postgres asli
                },
              }),
            }
          },
          maybeSingle: async () => {  // maybeSingle dipakai untuk pre-check dan pemulihan
            if (mode === 'select') {  // mode select sesudah galat: baca pemenang
              selectPhase += 1  // hitung pemanggilan select
              // Panggilan pertama (pre-check) kosong seolah tab paralel belum commit; panggilan kedua (recovery 23505) mengembalikan baris pemenang.
              return { data: selectPhase === 1 ? null : winningRow, error: null }
            }
            return { data: null, error: null }  // sukses tanpa data
          },
        }
        return b
      }
      // Tabel pendukung jawaban formulir & resume
      const empty: any = {  // objek kosong yang bisa disambung dan juga di-await
        select() { return empty },  // tiruan tabel lain kosong
        eq() { return empty },
        order() { return empty },
        limit: async () => ({ data: [], error: null }),  // limit mengakhiri rantai dengan data kosong
        maybeSingle: async () => ({ data: null, error: null }),  // maybeSingle kosong
        then(resolveFn: any, rejectFn: any) { return Promise.resolve({ data: [], error: null }).then(resolveFn, rejectFn) },  // then: membuat objek ini bisa di-await seperti promise
      }
      return empty  // kembalikan rantai kosong
    },
  }

  const app = Fastify()  // server uji
  app.addHook('preHandler', async (req: any) => { req.user = { id: U1 } })  // hook auth palsu
  await app.register(approvalRoutes, {  // daftarkan rute dengan raceDb
    prefix: '/api/approvals',  // awalan rute
    db: raceDb,  // database balapan
    guard: { checkActionRateLimit: async () => {} },  // penjaga longgar
  })

  const res = await app.inject({  // request POST dari tab kedua
    method: 'POST',  // kirim dari tab kedua
    url: '/api/approvals',
    payload: {  // isi permintaan
      job_id: J1,
      application_id: A1,
      job_title: 'Backend Engineer',
      company: 'PT Test',
      platform: 'greenhouse',
      cover_letter: 'Surat dari tab kedua.',  // surat dari tab kedua
    },
  })
  assert.equal(res.statusCode, 200, 'race 23505 wajib membalas 200, bukan 500')  // harapan: 200 (bukan 500)
  assert.equal(res.json().id, APR1)  // harapan: id baris pemenang dikembalikan
  assert.equal(selectPhase, 2)  // harapan: select dijalankan dua kali (pre-check + pemulihan)
  await app.close()  // tutup server

  // Baca file DRAFT SQL indeks unik sebagai teks (tes pembaca teks).
  const draftSql = readFileSync(
    resolve(import.meta.dirname, '../../database/migrations/DRAFT_2026-11-26_approval_pending_unique.sql'),  // baca draf migrasi pembatas unik
    'utf8'
  )
  assert.match(draftSql, /SELECT user_id, job_id, count\(\*\)/i)  // harapan: SQL mencari duplikat lebih dulu (SELECT user_id, job_id, count)
  assert.match(draftSql, /WHERE status = 'pending'/i)  // harapan: hanya yang berstatus pending
  assert.match(draftSql, /GROUP BY 1, 2/i)  // harapan: dikelompokkan per user dan lowongan
  assert.match(draftSql, /HAVING count\(\*\) > 1/i)  // harapan: yang jumlahnya lebih dari 1 dilaporkan
  assert.match(draftSql, /CREATE UNIQUE INDEX IF NOT EXISTS approval_requests_one_pending_per_job/i)  // harapan: membuat indeks unik approval_requests_one_pending_per_job
  assert.match(draftSql, /ON public\.approval_requests \(user_id, job_id\)/i)  // harapan: indeks pada kolom (user_id, job_id)
  assert.match(draftSql, /deploy terlebih dahulu/i)  // harapan: ada catatan bahwa harus di-deploy terlebih dahulu
})

/** FakeDb dengan indeks unik parsial `(user_id, job_id) where status = 'pending'`, tanpa memperhatikan kedaluwarsa (seperti di Postgres). */
// Helper: membungkus FakeDb dengan indeks unik parsial supaya insert kedua yang pending bentrok (23505) seperti di Postgres.
function withPendingUniqueIndex(db: FakeDb) {
  return {  // objek mirip klien database
    tables: db.tables,  // tabel dipakai bersama db asli
    from(table: string) {  // from(table): meneruskan ke db asli
      const q: any = db.from(table)  // bungkus from untuk menyisipkan galat duplikat
      if (table !== 'approval_requests') return q  // hanya tabel approval_requests yang dimodifikasi
      const realInsert = q.insert.bind(q)  // simpan fungsi insert asli
      q.insert = (payload: any) => {  // ganti insert dengan versi yang mengecek bentrok
        const clash = db.rows('approval_requests').some(  // cari baris pending milik user dan lowongan yang sama
          (r) => r.status === 'pending' && r.user_id === payload.user_id && r.job_id === payload.job_id  // persetujuan pending sama sudah ada
        )
        if (clash) {  // bentrok: kembalikan error 23505
          return {  // galat duplikat saat insert
            select: async () => ({
              data: null,
              error: { code: '23505', message: 'duplicate key value violates unique constraint "approval_requests_one_pending_per_job"' },  // pesan galat unik
            }),
          }
        }
        return realInsert(payload)  // tidak bentrok: pakai insert asli
      }
      return q  // kembalikan rantai
    },
  }
}

// Perilaku: pending kedaluwarsa yang menahan indeks unik dilepas (jadi expired) lalu persetujuan baru dibuat.
// Dicegah: pengguna terjebak mendapat baris basi yang tidak bisa disetujui.
test('Gelombang 10: pending kedaluwarsa yang menahan indeks unik dilepas lalu persetujuan baru dibuat (bukan mengembalikan baris basi)', async () => {
  const past = new Date(Date.now() - 3_600_000).toISOString()  // satu jam ke belakang
  // FakeDb awal: satu pending milik U1 yang sudah kedaluwarsa.
  const db = new FakeDb({
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Test', visibility: 'public' }],  // lowongan publik
    approval_requests: [{ id: APR1, user_id: U1, job_id: J1, status: 'pending', expires_at: past, cover_letter: 'Surat basi' }],  // persetujuan lama kedaluwarsa
  })
  const app = await buildAsHeaderUser(withPendingUniqueIndex(db) as any)  // server di atas db dengan indeks unik
  const res = await app.inject({  // U1 mengajukan lagi
    method: 'POST',  // kirim persetujuan baru
    url: '/api/approvals',
    payload: { job_id: J1, job_title: 'Backend Engineer', company: 'PT Test', platform: 'greenhouse', cover_letter: 'Surat segar.' },  // isi permintaan
  })
  assert.equal(res.statusCode, 200)  // harapan: 200
  const body = res.json()  // ambil isi balasan
  assert.notEqual(body.id, APR1, 'tidak boleh mengembalikan baris kedaluwarsa')  // harapan: bukan baris basi
  assert.equal(body.status, 'pending')  // harapan: status baru pending
  assert.equal(body.cover_letter, 'Surat segar.')  // harapan: isi surat dari request baru
  assert.ok(Date.parse(body.expires_at) > Date.now())  // harapan: masa berlaku di masa depan
  const stale = db.rows('approval_requests').find((r) => r.id === APR1)!  // baris lama di FakeDb
  assert.equal(stale.status, 'expired')  // harapan: baris lama diubah menjadi expired
  assert.equal(db.rows('approval_requests').filter((r) => r.status === 'pending').length, 1)  // harapan: hanya ada satu baris pending
  await app.close()  // tutup server
})

// Perilaku: pemulihan 23505 tidak pernah mengembalikan baris milik user lain.
// Dicegah: kebocoran isi surat milik U2 ke U1 lewat jalur pemulihan.
test('Gelombang 10: pemulihan 23505 tidak pernah mengembalikan baris pengguna lain', async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString()  // waktu depan
  // FakeDb awal: hanya U2 yang punya pending.
  const db = new FakeDb({
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Test', visibility: 'public' }],  // lowongan publik
    approval_requests: [{ id: APR2, user_id: U2, job_id: J1, status: 'pending', expires_at: future, cover_letter: 'Rahasia milik U2' }],  // persetujuan milik U2
  })
  // Paksa 23505 untuk U1 padahal U1 tidak punya baris pending (mis. bentrok lain): jawabannya galat, bukan baris U2.
  db.failOn('approval_requests', 'insert', 'duplicate key value violates unique constraint', '23505')  // failOn: memaksa insert approval_requests gagal dengan 23505
  const app = await buildAsHeaderUser(db)  // server dengan user dari header
  const res = await app.inject({  // U1 mengajukan
    method: 'POST',  // kirim dari U1
    url: '/api/approvals',
    payload: { job_id: J1, job_title: 'Backend Engineer', company: 'PT Test', platform: 'greenhouse', cover_letter: 'Surat U1.' },  // isi permintaan
  })
  assert.equal(res.statusCode, 500)  // harapan: 500 (galat), bukan data U2
  assert.ok(!res.body.includes(APR2))  // harapan: id baris U2 tidak ada di body
  assert.ok(!res.body.includes('Rahasia milik U2'))  // harapan: isi rahasia U2 tidak ada di body
  await app.close()  // tutup server
})
