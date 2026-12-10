// Tes integrasi ringan untuk jalur poster off-portal (api/routes/jobs.ts) dan penyimpanan lowongan pribadi (services/off-portal-save.service.ts).
// Jenis: HTTP-level lewat Fastify app.inject; OCR, pembaca QR, dan database dipalsukan. Jalankan: npx tsx --test tests/off-portal-save-and-poster.test.ts
// Konsep: poster gambar dibaca OCR (teks) dan QR (tautan); lowongan hasilnya disimpan sebagai baris PRIBADI di tabel jobs, dan bila kolom migrasi belum ada, pengguna diberi pesan jelas.
// Padanan Laravel: feature test upload gambar dengan Storage::fake dan mock service OCR; tabel jobs dengan global scope pemilik.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { jobRoutes } from '../api/routes/jobs.js'  // rute lowongan yang diuji
import { approvalDispatchTarget, classifyJobChannel } from '../services/apply-channel.js'  // penentu saluran melamar dan tujuan kirim persetujuan
import { PRIVATE_JOBS_MIGRATION_FILE, savePrivateOffPortalJobs } from '../services/off-portal-save.service.js'  // nama file migrasi dan penyimpan lowongan pribadi

// Gambar PNG 1x1 piksel (base64) sebagai muatan unggahan palsu; isinya tidak dibaca karena OCR dipalsukan.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

// Penjaga laju tiruan: izinkan semua (batas laju diuji di file lain).
/** Guard tiruan: izinkan semua (batas ai-guard diuji di off-portal-gel3-hardening.test.ts). */
const allowGuard = { checkActionRateLimit: async () => {} }  // tidak melempar = diizinkan

// Pembantu: database palsu untuk tabel jobs; bila migrasi belum diterapkan, kolom privat memicu galat Postgres seperti aslinya.
function makePrivateJobsFakeDb(opts: { migrationApplied: boolean }) {
  const rows: any[] = []  // penampung baris yang tersimpan
  let seq = 1  // penomoran id palsu
  const db = {
    from(table: string) {  // tiruan from(): hanya tabel jobs yang boleh dipakai
      assert.equal(table, 'jobs')  // tabel selain jobs menggagalkan tes
      return {
        select(cols: string) {  // tiruan select untuk cek duplikat
          const filters: Array<[string, any]> = []  // syarat eq yang dikumpulkan
          const q: any = {
            eq(col: string, val: any) {  // tiruan eq()
              filters.push([col, val])  // simpan syarat
              return q  // lanjut berantai
            },
            limit(_n: number) {  // tiruan limit() yang mengeksekusi
              if (!opts.migrationApplied && /created_by|visibility|publication_fingerprint/.test(cols)) {  // sebelum migrasi: kolom baru tidak ada
                return Promise.resolve({
                  data: null,  // galat kolom tidak ada (42703)
                  error: { code: '42703', message: 'column jobs.created_by does not exist' },
                })
              }
              const matched = rows.filter((r) => filters.every(([c, v]) => r[c] === v))  // baris yang cocok semua syarat
              return Promise.resolve({ data: matched, error: null })  // hasil tanpa galat
            },
          }
          return q  // kembalikan rantai
        },
        insert(payload: any) {  // tiruan insert
          return {
            select() {
              if (!opts.migrationApplied) {  // tiruan select setelah insert
                return Promise.resolve({  // sebelum migrasi: galat kolom tidak dikenal
                  data: null,
                  error: { code: 'PGRST204', message: "Could not find the 'visibility' column of 'jobs'" },  // galat skema PostgREST (PGRST204)
                })
              }
              const row = { id: `priv-job-${seq++}`, ...payload }  // buat baris dengan id palsu
              rows.push(row)  // simpan di penampung
              return Promise.resolve({ data: [row], error: null })  // balas sukses
            },
          }
        },
      }
    },
  }
  return { db, rows }  // kembalikan db dan baris
}

// Perilaku: rute parse poster menggabungkan teks OCR dan tautan QR menjadi kandidat, menolak gambar rusak, dan menolak tautan QR berbahaya.
test('Gelombang 3 parse poster: menggabungkan OCR teks + QR URL ke parser off-portal dengan laporan anti-scam', async () => {
  const app = Fastify()  // aplikasi tanpa port
  app.addHook('preHandler', async (req) => {  // pengait: pengguna dari header uji
    if (req.headers['x-test-user']) (req as any).user = { id: String(req.headers['x-test-user']) }  // pengguna login palsu bila header ada
  })
  await app.register(jobRoutes, {  // daftarkan rute lowongan
    prefix: '/api/jobs',
    guard: allowGuard,  // penjaga laju longgar
    posterOcr: async () => ({  // OCR palsu
      status: 'ok',  // berhasil
      text: 'PT Sinar Karya\nWe Are Hiring:\n1. Frontend Engineer\n2. UI/UX Designer\nLokasi: Bandung',  // teks poster: dua posisi
      truncated: false,  // tidak terpotong
    }),
    qrDecoder: async () => ({  // pembaca QR palsu
      rawTexts: ['https://forms.gle/SinarKaryaApply2026', 'http://127.0.0.1/secret'],  // dua tautan: satu aman, satu alamat internal
      urls: ['https://forms.gle/SinarKaryaApply2026'],  // hanya tautan aman yang diterima
      rejectedUrls: ['http://127.0.0.1/secret'],  // tautan internal ditolak
      method: 'png_native',  // metode baca QR
    }),
  })
  await app.ready()  // siap menerima permintaan
  try {  // try/finally supaya aplikasi pasti ditutup
    const res = await app.inject({  // kirim poster
      method: 'POST',
      url: '/api/jobs/off-portal/parse',
      headers: { 'x-test-user': 'user-1' },  // pengguna uji
      payload: {  // muatan gambar PNG
        imageBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
      },
    })
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    const body = res.json()  // isi balasan
    assert.equal(body.sourceType, 'off_portal_poster')  // jenis sumber poster
    assert.equal(body.jobs.length, 2)  // dua kandidat
    assert.equal(body.jobs[0].applyUrl, 'https://forms.gle/SinarKaryaApply2026')  // tautan melamar dari QR
    assert.equal(body.jobs[0].formProvider, 'google_forms')  // penyedia formulir Google Forms
    assert.equal(body.ocr.status, 'ok')  // status OCR ok
    assert.deepEqual(body.qr.decodedUrls, ['https://forms.gle/SinarKaryaApply2026'])  // URL QR yang diterima
    assert.deepEqual(body.rejectedUrls, ['http://127.0.0.1/secret'])  // URL yang ditolak dicatat

    // Tolak gambar rusak dengan 400 invalid_image
    const bad = await app.inject({  // kirim bukan gambar
      method: 'POST',
      url: '/api/jobs/off-portal/parse',
      headers: { 'x-test-user': 'user-1' },
      payload: { imageBase64: Buffer.from('not-an-image').toString('base64') },  // isi bukan gambar
    })
    assert.equal(bad.statusCode, 400)  // 400 Bad Request
    assert.equal(bad.json().code, 'invalid_image')  // kode gambar tidak valid
  } finally {
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: parse poster tanpa OCR dan tanpa QR tidak error 500; mengembalikan 0 kandidat dan peringatan.
test('Gelombang 3 parse poster tanpa OCR & tanpa QR: tidak error 500, kembalikan warnings jelas', async () => {
  const app = Fastify()  // aplikasi
  app.addHook('preHandler', async (req) => {  // pengait pengguna
    ;(req as any).user = { id: 'user-1' }  // pengguna login palsu
  })
  await app.register(jobRoutes, {  // rute lowongan
    prefix: '/api/jobs',
    guard: allowGuard,  // penjaga longgar
    posterOcr: async () => ({ status: 'unavailable', text: '', truncated: false }),  // OCR tidak tersedia
    qrDecoder: async () => ({ rawTexts: [], urls: [], rejectedUrls: [], method: 'png_native' }),  // QR kosong
  })
  await app.ready()  // siap
  try {  // try/finally
    const res = await app.inject({  // kirim poster
      method: 'POST',
      url: '/api/jobs/off-portal/parse',
      payload: { imageBase64: TINY_PNG_BASE64 },  // muatan gambar
    })
    assert.equal(res.statusCode, 200)  // tetap 200
    const body = res.json()
    assert.equal(body.jobs.length, 0)  // nol kandidat
    assert.ok(body.warnings.some((w: string) => /GEMINI_API_KEY|OCR/i.test(w)))  // ada peringatan soal kunci OCR
  } finally {
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: bila kolom migrasi belum ada, simpan lowongan privat gagal dengan pesan yang menyebut nama file migrasi dan tidak menulis baris publik.
test('Gelombang 3 save lowongan privat: saat kolom DRAFT belum ada -> pesan jelas, tidak error, 0 baris ditulis', async () => {
  const { db, rows } = makePrivateJobsFakeDb({ migrationApplied: false })  // database palsu pra-migrasi
  const res = await savePrivateOffPortalJobs(db as any, 'user-1', [  // simpan satu lowongan email
    {
      title: 'Backend Engineer',  // judul
      company: 'PT Maju',
      location: 'Jakarta',
      description: 'Kirim CV ke hr@maju.id',
      sourceType: 'off_portal_poster',
      applyEmail: 'hr@maju.id',  // tautan email melamar
    },
  ])
  assert.equal(res.saved, false)  // tidak tersimpan
  assert.equal(res.migrationRequired, true)  // butuh migrasi
  assert.equal(res.code, 'private_jobs_migration_required')  // kode migrasi diperlukan
  assert.ok(res.message.includes(PRIVATE_JOBS_MIGRATION_FILE))  // pesan menyebut file migrasi
  assert.equal(rows.length, 0, 'tidak boleh menyisipkan baris publik bila migrasi privat belum ada')  // tidak ada baris yang disisipkan
})

// Perilaku: bila kolom migrasi ada, simpan sebagai privat (visibility private, created_by pengguna); simpan ulang dianggap duplikat; saluran melamar dikenali.
test('Gelombang 3 save lowongan privat: saat kolom migrasi ada -> simpan privat idempoten dan rute kanal persetujuan tepat', async () => {
  const { db, rows } = makePrivateJobsFakeDb({ migrationApplied: true })  // database palsu pasca-migrasi
  const items = [  // dua lowongan: email dan WhatsApp
    {
      title: 'Frontend Intern',  // poster dengan email
      company: 'PT Karya',
      location: 'Yogyakarta (Hybrid)',  // lokasi hybrid
      description: 'Kirim lamaran ke talent@karya.id',
      sourceType: 'off_portal_poster',
      applyEmail: 'talent@karya.id',  // email melamar
    },
    {
      title: 'Admin Operasional',  // caption dengan WhatsApp
      company: 'CV Sejahtera',
      location: 'Bandung',
      description: 'Daftar via WhatsApp https://wa.me/6281234567890',
      sourceType: 'off_portal_caption',
      whatsappUrl: 'https://wa.me/6281234567890',  // tautan WhatsApp
    },
  ]

  const first = await savePrivateOffPortalJobs(db as any, 'user-1', items)  // simpan pertama
  assert.equal(first.saved, true)  // tersimpan
  assert.equal(first.migrationRequired, false)  // tanpa kebutuhan migrasi
  assert.equal(first.insertedCount, 2)  // dua disisipkan
  assert.equal(first.duplicateCount, 0)  // tidak ada duplikat
  assert.equal(rows.length, 2)  // dua baris di database palsu
  assert.equal(rows[0].visibility, 'private')  // visibilitas privat
  assert.equal(rows[0].created_by, 'user-1')  // dimiliki pengguna
  assert.equal(rows[0].type, 'internship')  // jenis internship dari judul
  assert.equal(rows[0].workplace_type, 'hybrid')  // tipe kerja hybrid dari lokasi

  // Klik simpan ulang = idempoten, tidak menambah duplikat.
  const second = await savePrivateOffPortalJobs(db as any, 'user-1', items)  // simpan kedua dengan data sama
  assert.equal(second.saved, true)  // berhasil
  assert.equal(second.insertedCount, 0)  // tidak ada yang disisipkan
  assert.equal(second.duplicateCount, 2)  // dua dianggap duplikat
  assert.equal(rows.length, 2)  // baris tetap dua

  // Kanal persetujuan dari baris privat yang tersimpan:
  const emailClass = classifyJobChannel(rows[0])  // klasifikasi saluran lowongan email
  assert.equal(emailClass.channel, 'email_direct')  // saluran email langsung
  assert.equal(approvalDispatchTarget(emailClass), 'email_direct')  // tujuan kirim: email langsung

  const waClass = classifyJobChannel(rows[1])  // klasifikasi lowongan WhatsApp
  assert.equal(waClass.platform, 'whatsapp')  // platform WhatsApp
  assert.equal(waClass.manualOnly, true)  // hanya manual (tidak otomatis)
  assert.equal(approvalDispatchTarget(waClass), 'manual')  // tujuan kirim: manual
})
