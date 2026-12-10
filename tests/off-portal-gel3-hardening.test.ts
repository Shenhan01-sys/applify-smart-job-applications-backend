// Tes pengerasan keamanan untuk jalur unggah poster off-portal: rute /api/jobs/off-portal/parse dan /save (api/routes/jobs.ts), ai-guard, off-portal-save.service, dan qr-decoder.service.
// Jenis: integrasi ringan (Fastify app.inject) + unit; OCR, dekoder QR, penjaga laju, dan database dipalsukan, gambar PNG/JPEG/WebP dirakit di file ini. Jalankan: npx tsx --test tests/off-portal-gel3-hardening.test.ts
// Konsep: unggahan gambar memakan biaya OCR, jadi penjaga laju (3 per menit, 20 per jam) dipanggil sebelum OCR; gagal periksa laju = 503; galat database tidak membocorkan detail; gambar raksasa tidak dibuka.
// Padanan Laravel: feature test endpoint upload dengan RateLimiter, mock service OCR, dan abort_if; tes unit parser header gambar.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import zlib from 'node:zlib'  // zlib bawaan Node untuk membuat PNG
import Fastify from 'fastify'  // Fastify untuk tes rute
import { jobRoutes, OFF_PORTAL_IMAGE_ACTION, OFF_PORTAL_IMAGE_LIMITS } from '../api/routes/jobs.js'  // rute lowongan, nama aksi dan batas laju unggah gambar
import { AiAccessError, AiGuardService } from '../services/ai-guard.service.js'  // penjaga AI asli dan galat aksesnya
// Dari penyimpan lowongan pribadi:
import {
  MAX_PRIVATE_OFF_PORTAL_JOBS_PER_USER,  // batas jumlah lowongan privat per pengguna
  savePrivateOffPortalJobs,  // simpan lowongan pribadi
} from '../services/off-portal-save.service.js'
// Dari dekoder QR:
import {
  QR_SCAN_BUDGET_MS,  // anggaran waktu pemindaian QR
  decodeQrStringsFromRgba,  // dekode QR dari piksel
  decodeQrUrlsFromImage,  // dekode tautan dari gambar
  decodePngRgba,  // baca piksel PNG
  isBrowserDecodableSize,  // cek ukuran aman untuk dibuka browser
  peekImageDimensions,  // baca ukuran gambar dari header
} from '../services/qr-decoder.service.js'

/**
 * Pengerasan Gelombang 3 (off-portal): batas laju ai-guard untuk unggahan gambar, dekoder QR tahan gambar buatan,
 * batas dimensi sebelum Chromium, dan penyimpanan lowongan privat yang tidak pernah 500 karena kolom migrasi belum ada.
 */

const TINY_PNG_BASE64 =  // PNG 1x1 piksel (base64) sebagai muatan unggahan
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

const OK_OCR = async () => ({ status: 'ok' as const, text: 'PT Maju\nHiring: Data Analyst\nKirim CV ke hr@maju.id', truncated: false })  // OCR palsu yang sukses
const NO_QR = async () => ({ rawTexts: [], urls: [], rejectedUrls: [], method: 'png_native' as const })  // dekoder QR palsu tanpa hasil

// Pembantu: bangun aplikasi dengan pengguna palsu (user null = tanpa login) dan opsi rute yang disuntik.
async function buildApp(opts: Record<string, unknown> & { user?: { id: string } | null }) {
  const { user, ...routeOpts } = opts  // pisahkan pengguna dari opsi rute
  const app = Fastify()  // aplikasi
  app.addHook('preHandler', async (req) => {  // pengait sebelum handler
    if (user !== null) (req as any).user = user ?? { id: 'user-1' }  // pasang pengguna kecuali null
  })
  await app.register(jobRoutes, { prefix: '/api/jobs', ...routeOpts } as any)  // daftarkan rute lowongan
  await app.ready()  // siap
  return app  // kembalikan aplikasi
}

// ---------------------------------------------------------------------------
// /off-portal/parse: ai-guard
// ---------------------------------------------------------------------------

// Perilaku: batas ai-guard dipanggil sebelum OCR dengan aksi sendiri dan batas 3 per menit, 20 per jam.
test('parse gambar: batas ai-guard dipanggil sebelum OCR dengan action sendiri dan batas 3/menit, 20/jam', async () => {
  const calls: any[] = []  // catatan panggilan guard
  let ocrCalls = 0  // penghitung OCR
  const app = await buildApp({  // aplikasi
    guard: { checkActionRateLimit: async (...args: any[]) => void calls.push(args) },  // guard palsu yang mencatat argumen
    posterOcr: async () => {  // OCR palsu
      ocrCalls++  // hitung
      assert.equal(calls.length, 1, 'guard harus dipanggil lebih dulu daripada OCR')  // guard harus sudah dipanggil
      return OK_OCR()  // lanjut sukses
    },
    qrDecoder: NO_QR,  // dekoder QR kosong
  })
  try {  // try/finally untuk menutup aplikasi
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: TINY_PNG_BASE64 } })  // kirim gambar
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    assert.equal(ocrCalls, 1)  // OCR sekali
    assert.equal(calls[0][0], 'user-1')  // id pengguna
    assert.equal(calls[0][1], OFF_PORTAL_IMAGE_ACTION)  // nama aksi
    assert.deepEqual(calls[0][3], OFF_PORTAL_IMAGE_LIMITS)  // batas yang dipakai
    assert.deepEqual(OFF_PORTAL_IMAGE_LIMITS, { perMinute: 3, perHour: 20 })  // nilai batas sesuai
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: batas terlewati dijawab 429 dengan Retry-After; OCR dan QR tidak dipanggil.
test('parse gambar: batas ai-guard terlewati -> 429 + Retry-After, OCR dan QR tidak dijalankan', async () => {
  let ocrCalls = 0  // penghitung OCR
  let qrCalls = 0  // penghitung QR
  const app = await buildApp({  // aplikasi
    guard: {  // guard palsu
      checkActionRateLimit: async () => {  // melempar galat 429
        throw new AiAccessError(429, 'rate_limited', 'Terlalu banyak unggahan poster. Coba lagi dalam 42 detik.', { retryAfterSec: 42 })
      },
    },
    posterOcr: async () => (ocrCalls++, OK_OCR()),  // OCR menghitung
    qrDecoder: async () => (qrCalls++, NO_QR()),  // QR menghitung
  })
  try {  // try/finally
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: TINY_PNG_BASE64 } })  // kirim gambar
    assert.equal(res.statusCode, 429)  // 429
    assert.equal(res.headers['retry-after'], '42')  // Retry-After 42 detik
    assert.equal(res.json().code, 'rate_limited')  // kode rate_limited
    assert.equal(ocrCalls, 0)  // OCR tidak dipanggil
    assert.equal(qrCalls, 0)  // QR tidak dipanggil
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: pemeriksaan batas gagal dijawab 503 yang jelas (bukan 500) tanpa membocorkan detail dan tanpa OCR.
test('parse gambar: pemeriksaan batas gagal -> 503 jelas (tidak 500, tidak lanjut ke OCR)', async () => {
  let ocrCalls = 0  // penghitung OCR
  const app = await buildApp({  // aplikasi
    guard: {  // guard palsu
      checkActionRateLimit: async () => {  // melempar galat database
        throw new Error('db down: secret-detail')  // galat berisi detail rahasia
      },
    },
    posterOcr: async () => (ocrCalls++, OK_OCR()),  // OCR menghitung
    qrDecoder: NO_QR,  // QR kosong
  })
  try {  // try/finally
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: TINY_PNG_BASE64 } })  // kirim gambar
    assert.equal(res.statusCode, 503)  // 503
    assert.equal(res.json().code, 'rate_limit_check_failed')  // kode rate_limit_check_failed
    assert.doesNotMatch(res.body, /secret-detail/)  // detail rahasia tidak bocor
    assert.equal(ocrCalls, 0)  // OCR tidak dipanggil
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: gambar tidak valid dan teks biasa tidak memakai jatah ai-guard.
test('parse: gambar tidak valid dan teks biasa tidak memakai jatah ai-guard', async () => {
  let guardCalls = 0  // penghitung guard
  const app = await buildApp({  // aplikasi
    guard: { checkActionRateLimit: async () => void guardCalls++ },  // guard yang menghitung
    posterOcr: OK_OCR,  // OCR palsu
    qrDecoder: NO_QR,  // QR kosong
  })
  try {  // try/finally
    const bad = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: Buffer.from('bukan gambar sama sekali').toString('base64') } })  // gambar tidak valid
    assert.equal(bad.statusCode, 400)  // 400
    const huge = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: 'A'.repeat(7 * 1024 * 1024) } })  // gambar terlalu besar
    assert.equal(huge.statusCode, 413)  // 413
    assert.equal(huge.json().code, 'image_too_large')  // kode image_too_large
    const text = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { rawText: 'PT Maju membuka lowongan Data Analyst. Kirim CV ke hr@maju.id' } })  // teks biasa
    assert.equal(text.statusCode, 200, text.body)  // 200
    assert.equal(guardCalls, 0)  // guard tidak dipanggil
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: tanpa pengguna dijawab 401 sebelum guard, OCR, dan QR disentuh.
test('parse: tanpa user -> 401 sebelum guard, OCR, dan QR disentuh', async () => {
  let touched = 0  // penghitung sentuhan
  const app = await buildApp({  // aplikasi tanpa pengguna
    user: null,  // tanpa login
    guard: { checkActionRateLimit: async () => void touched++ },  // guard menghitung
    posterOcr: async () => (touched++, OK_OCR()),  // OCR menghitung
    qrDecoder: async () => (touched++, NO_QR()),  // QR menghitung
  })
  try {  // try/finally
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: TINY_PNG_BASE64 } })  // kirim gambar
    assert.equal(res.statusCode, 401)  // 401
    assert.equal(touched, 0)  // tidak ada yang disentuh
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: dekoder QR yang melempar galat tetap dijawab 200 (QR dianggap kosong), bukan 500.
test('parse: dekoder QR melempar galat -> tetap 200 (QR dianggap kosong), bukan 500', async () => {
  const app = await buildApp({  // aplikasi
    guard: { checkActionRateLimit: async () => {} },  // guard longgar
    posterOcr: OK_OCR,  // OCR sukses
    qrDecoder: async () => {  // dekoder QR melempar
      throw new Error('RangeError: array buatan')  // galat buatan
    },
  })
  try {  // try/finally
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/parse', payload: { imageBase64: TINY_PNG_BASE64 } })  // kirim gambar
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    assert.equal(res.json().qr.method, 'none')  // QR metode none
    assert.ok(res.json().jobs.length >= 1)  // lowongan dari OCR tetap ada
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: AiGuardService asli: RPC menolak menyebabkan checkActionRateLimit melempar AiAccessError 429 dengan Retry-After.
test('AiGuardService asli: RPC menolak -> checkActionRateLimit melempar AiAccessError 429 untuk action off_portal_ocr', async () => {
  const seen: any[] = []  // catatan panggilan RPC
  const client = {  // klien database palsu
    from() {  // from tidak boleh dipakai
      throw new Error('tidak boleh dipakai bila RPC menjawab')
    },
    async rpc(fn: string, args: Record<string, unknown>) {  // rpc palsu
      seen.push([fn, args])  // catat nama fungsi dan argumen
      return { data: { allowed: false, retry_after_sec: 12 }, error: null }  // jawaban: ditolak, tunggu 12 detik
    },
  }
  const guard = new AiGuardService(client as any)  // guard asli dengan klien palsu
  await assert.rejects(  // harus ditolak
    () => guard.checkActionRateLimit('user-9', OFF_PORTAL_IMAGE_ACTION, '/api/jobs/off-portal/parse', OFF_PORTAL_IMAGE_LIMITS, 'Terlalu banyak unggahan poster'),  // periksa batas aksi gambar
    (e: any) => e instanceof AiAccessError && e.statusCode === 429 && e.extra.retryAfterSec === 12,  // galat 429 dengan jeda
  )
  assert.equal(seen[0][1].p_action, OFF_PORTAL_IMAGE_ACTION)  // aksi yang dikirim ke RPC
  assert.equal(seen[0][1].p_per_minute, 3)  // batas per menit
  assert.equal(seen[0][1].p_per_hour, 20)  // batas per jam
})

// ---------------------------------------------------------------------------
// /off-portal/save
// ---------------------------------------------------------------------------

// Pembantu: database palsu yang kolom migrasinya belum ada (galat 42703) dan menghitung berapa kali insert dipanggil.
function missingColumnsDb(counters: { inserts: number }) {
  return {  // objek db
    from(table: string) {  // tiruan from
      assert.equal(table, 'jobs')  // hanya tabel jobs
      return {
        select() {  // tiruan select
          const q: any = {  // rantai query
            eq: () => q,  // eq berantai
            limit: () => Promise.resolve({ data: null, error: { code: '42703', message: 'column jobs.created_by does not exist' } }),  // limit mengembalikan galat kolom tidak ada
          }
          return q  // kembalikan rantai
        },
        insert() {  // tiruan insert
          counters.inserts++  // hitung insert
          return { select: () => Promise.resolve({ data: null, error: { code: 'PGRST204', message: "Could not find the 'visibility' column of 'jobs'" } }) }  // insert juga gagal
        },
      }
    },
  }
}

// Contoh satu lowongan yang akan disimpan.
const SAVE_ITEM = { title: 'Data Analyst', company: 'PT Maju', location: 'Jakarta', description: 'Kirim CV ke hr@maju.id', sourceType: 'off_portal_caption', applyEmail: 'hr@maju.id' }

// Perilaku: kolom migrasi belum ada (kondisi produksi sekarang) dijawab 200 dengan migrationRequired dan tanpa insert.
test('POST /off-portal/save: kolom migrasi belum ada (produksi sekarang) -> 200 migrationRequired, nol insert, bukan 500', async () => {
  const counters = { inserts: 0 }  // penghitung insert
  const app = await buildApp({ db: missingColumnsDb(counters) })  // aplikasi dengan db palsu
  try {  // try/finally
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/save', payload: { jobs: [SAVE_ITEM] } })  // kirim simpan
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    const body = res.json()  // isi balasan
    assert.equal(body.saved, false)  // tidak tersimpan
    assert.equal(body.migrationRequired, true)  // butuh migrasi
    assert.equal(body.code, 'private_jobs_migration_required')  // kode migrasi privat diperlukan
    assert.match(body.message, /DRAFT_2026-11-26_private_offportal_jobs\.sql/)  // pesan menyebut nama file migrasi
    assert.equal(counters.inserts, 0)  // tidak ada insert
  } finally {  // tutup aplikasi
    await app.close()
  }
})

// Perilaku: tanpa pengguna 401; daftar kosong 400; galat database tak terduga 500 tanpa membocorkan isi.
test('POST /off-portal/save: tanpa user 401; daftar kosong 400; galat DB tak terduga -> 500 generik tanpa bocoran', async () => {
  const noUser = await buildApp({ user: null, db: missingColumnsDb({ inserts: 0 }) })  // aplikasi tanpa pengguna
  try {  // try/finally
    const res = await noUser.inject({ method: 'POST', url: '/api/jobs/off-portal/save', payload: { jobs: [SAVE_ITEM] } })  // kirim simpan
    assert.equal(res.statusCode, 401)  // 401
  } finally {  // tutup
    await noUser.close()  // tutup
  }

  const app = await buildApp({ db: missingColumnsDb({ inserts: 0 }) })  // aplikasi dengan pengguna
  try {  // try/finally
    const empty = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/save', payload: { jobs: [] } })  // daftar kosong
    assert.equal(empty.statusCode, 400)  // 400
    assert.equal(empty.json().code, 'invalid_items')  // kode invalid_items
  } finally {  // tutup
    await app.close()  // tutup
  }

  const broken = await buildApp({  // aplikasi dengan database yang gagal
    db: {  // db
      from() {  // tiruan from
        return {  // objek
          select() {  // tiruan select
            const q: any = { eq: () => q, limit: () => Promise.resolve({ data: null, error: { code: '57P01', message: 'terminating connection: password=hunter2' } }) }  // galat berisi rahasia
            return q  // kembalikan rantai
          },
        }
      },
    },
  })
  try {  // try/finally
    const res = await broken.inject({ method: 'POST', url: '/api/jobs/off-portal/save', payload: { jobs: [SAVE_ITEM] } })  // kirim simpan
    assert.equal(res.statusCode, 500)  // 500
    assert.equal(res.json().code, 'off_portal_save_failed')  // kode off_portal_save_failed
    assert.doesNotMatch(res.body, /hunter2/)  // rahasia tidak bocor
  } finally {  // try/finally
    await broken.close()  // tutup
  }
})

// Perilaku: batas lowongan privat per pengguna dijawab 409 private_jobs_limit_reached tanpa insert.
test('save: batas lowongan privat per pengguna -> 409 private_jobs_limit_reached, tanpa insert', async () => {
  let inserts = 0  // penghitung insert
  const db = {  // database palsu
    from() {  // tiruan from
      return {  // objek
        select(_cols: string, o?: { head?: boolean }) {  // tiruan select (bisa mode hitung saja)
          const q: any = {  // rantai
            eq: () => q,  // eq berantai
            limit: () => Promise.resolve({ data: [], error: null }),  // limit kosong
            then: (resolve: any) => resolve(o?.head ? { count: MAX_PRIVATE_OFF_PORTAL_JOBS_PER_USER, error: null } : { data: [], error: null }),  // hitungan sudah di batas
          }
          return q  // kembalikan rantai
        },
        insert() {  // tiruan insert
          inserts++  // hitung
          return { select: () => Promise.resolve({ data: [], error: null }) }  // sukses kosong
        },
      }
    },
  }
  const direct = await savePrivateOffPortalJobs(db as any, 'user-1', [SAVE_ITEM])  // simpan langsung lewat service
  assert.equal(direct.saved, false)  // tidak tersimpan
  assert.equal(direct.code, 'private_jobs_limit_reached')  // kode batas tercapai
  assert.equal(inserts, 0)  // tidak ada insert

  const app = await buildApp({ db })  // aplikasi
  try {  // try/finally
    const res = await app.inject({ method: 'POST', url: '/api/jobs/off-portal/save', payload: { jobs: [SAVE_ITEM] } })  // lewat rute
    assert.equal(res.statusCode, 409)  // 409
    assert.equal(res.json().code, 'private_jobs_limit_reached')  // kode batas tercapai
  } finally {  // try/finally
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: dua simpan bersamaan (23505 dari indeks unik) memakai baris yang sudah ada sebagai duplikat.
test('save: dua simpan bersamaan (23505 dari indeks unik) memakai baris yang sudah ada, bukan 500', async () => {
  const existing = { id: 'priv-1', created_by: 'user-1', visibility: 'private', title: 'Data Analyst' }  // baris yang sudah ada
  let lookups = 0  // penghitung pencarian
  const db = {  // database palsu
    from() {  // tiruan from
      return {  // objek
        select(_cols: string, o?: { head?: boolean }) {  // tiruan select
          const q: any = {  // rantai
            eq: () => q,  // eq berantai
            limit: () => {  // limit pencarian
              lookups++  // hitung pencarian
              // 1: cek skema, 2: cek duplikat (belum ada), 3: cek ulang sesudah 23505 (sudah ada)
              return Promise.resolve({ data: lookups >= 3 ? [existing] : [], error: null })
            },
            then: (resolve: any) => resolve(o?.head ? { count: 0, error: null } : { data: [], error: null }),  // hitungan nol
          }
          return q  // kembalikan rantai
        },
        insert: () => ({ select: () => Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_jobs_private_fingerprint_unique"' } }) }),  // insert gagal karena duplikat
      }
    },
  }
  const res = await savePrivateOffPortalJobs(db as any, 'user-1', [SAVE_ITEM])  // simpan
  assert.equal(res.saved, true)  // berhasil
  assert.equal(res.insertedCount, 0)  // tidak ada insert baru
  assert.equal(res.duplicateCount, 1)  // satu duplikat
  assert.equal(res.jobs[0].id, 'priv-1')  // memakai id baris yang ada
})

// ---------------------------------------------------------------------------
// qr-decoder: gambar buatan dan batas dimensi
// ---------------------------------------------------------------------------

// Tabel CRC32 untuk potongan PNG (dibuat satu kali).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)  // 256 entri
  for (let n = 0; n < 256; n++) {  // tiap entri
    let c = n  // nilai awal
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1  // delapan putaran
    t[n] = c >>> 0  // simpan
  }
  return t  // kembalikan tabel
})()  // dipanggil langsung

// CRC32 untuk potongan PNG.
function crc32(buf: Buffer): number {
  let crc = 0xffffffff  // nilai awal
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)  // tiap byte
  return (crc ^ 0xffffffff) >>> 0  // balik bit
}

// Bentuk satu potongan PNG: panjang, tipe + data, CRC.
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)  // empat byte panjang
  len.writeUInt32BE(data.length)  // tulis panjang
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])  // tipe + data
  const crc = Buffer.alloc(4)  // empat byte CRC
  crc.writeUInt32BE(crc32(body))  // tulis CRC
  return Buffer.concat([len, body, crc])  // gabungkan
}

/** PNG RGB 8-bit papan catur dengan kotak `cell` piksel (pola buatan yang dulu membuat pemindai macet berdetik-detik). */
function checkerPng(size: number, cell: number): Buffer {
  const ihdr = Buffer.alloc(13)  // header IHDR
  ihdr.writeUInt32BE(size, 0)  // lebar
  ihdr.writeUInt32BE(size, 4)  // tinggi
  ihdr[8] = 8  // kedalaman bit 8
  ihdr[9] = 2  // jenis warna 2 = RGB
  const stride = size * 3 + 1  // lebar baris termasuk byte filter
  const raw = Buffer.alloc(size * stride)  // data mentah
  for (let y = 0; y < size; y++) {  // tiap baris
    for (let x = 0; x < size; x++) {  // tiap kolom
      const v = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0 ? 0 : 255  // papan catur hitam putih
      const o = y * stride + 1 + x * 3  // offset piksel
      raw[o] = raw[o + 1] = raw[o + 2] = v  // isi tiga kanal
    }
  }
  return Buffer.concat([  // gabungkan tanda tangan dan potongan
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),  // tanda tangan PNG
    pngChunk('IHDR', ihdr),  // IHDR
    pngChunk('IDAT', zlib.deflateSync(raw)),  // IDAT terkompres
    pngChunk('IEND', Buffer.alloc(0)),  // IEND
  ])
}

// Perilaku: PNG papan catur 2048x2048 selesai dalam anggaran waktu (dulu bisa menggantung tanpa batas) dan tidak menghasilkan tautan.
test('qr-decoder: PNG papan catur 2048x2048 selesai dalam anggaran waktu (dulu ~19 detik memblokir event loop)', async () => {
  const png = checkerPng(2048, 4)  // PNG buatan
  assert.ok(png.length < 200 * 1024, 'PNG buatan kecil, jauh di bawah batas 5 MB')  // kecil, jauh di bawah batas unggah
  const rgba = decodePngRgba(png)  // dekode piksel
  assert.ok(rgba)  // berhasil
  const started = Date.now()  // catat waktu
  const texts = decodeQrStringsFromRgba(rgba!)  // dekode QR
  const elapsed = Date.now() - started  // lama dekode
  assert.deepEqual(texts, [])  // tidak ada teks
  // Anggaran 1 detik + sisa pembulatan satu baris; margin lebar agar tidak rapuh di mesin lambat.
  assert.ok(elapsed < QR_SCAN_BUDGET_MS + 4000, `pemindaian memakan ${elapsed} ms`)
  const res = await decodeQrUrlsFromImage(png, 'image/png')  // dekode lewat jalur utuh
  assert.deepEqual(res.urls, [])  // tidak ada tautan
})

// Pembantu: bangun JPEG minimal berisi segmen SOF dengan lebar dan tinggi tertentu.
function jpegWithSof(width: number, height: number): Buffer {
  const sof = Buffer.alloc(19)  // segmen SOF0
  sof[0] = 0xff  // penanda
  sof[1] = 0xc0  // SOF0
  sof.writeUInt16BE(17, 2)  // panjang
  sof[4] = 8  // presisi 8 bit
  sof.writeUInt16BE(height, 5)  // tinggi
  sof.writeUInt16BE(width, 7)  // lebar
  sof[9] = 3  // tiga komponen
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])  // segmen APP0
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(8)])  // susun JPEG
}

// Pembantu: bangun header WebP minimal (VP8X, VP8L, atau VP8) dengan lebar dan tinggi tertentu.
function webpHeader(kind: 'VP8X' | 'VP8L' | 'VP8 ', width: number, height: number): Buffer {
  const b = Buffer.alloc(40)  // buffer 40 byte
  b.write('RIFF', 0, 'ascii')  // penanda RIFF
  b.writeUInt32LE(32, 4)  // ukuran
  b.write('WEBP', 8, 'ascii')  // penanda WEBP
  b.write(kind, 12, 'ascii')  // jenis potongan
  if (kind === 'VP8X') {  // VP8X: lebar dan tinggi disimpan minus satu
    b.writeUIntLE(width - 1, 24, 3)  // lebar
    b.writeUIntLE(height - 1, 27, 3)  // tinggi
  } else if (kind === 'VP8L') {  // VP8L: lossless
    b[20] = 0x2f  // tanda tangan VP8L
    b.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21)  // lebar dan tinggi dipadatkan
  } else {  // VP8: lossy
    b[23] = 0x9d  // tanda awal frame
    b[24] = 0x01  // tanda awal frame
    b[25] = 0x2a  // tanda awal frame
    b.writeUInt16LE(width, 26)  // lebar
    b.writeUInt16LE(height, 28)  // tinggi
  }
  return b  // kembalikan
}

// Perilaku: peekImageDimensions membaca header JPEG dan tiga jenis WebP tanpa mendekode gambar; data rusak null.
test('qr-decoder: peekImageDimensions membaca header JPEG dan tiga jenis WebP; header rusak -> null', () => {
  assert.deepEqual(peekImageDimensions(jpegWithSof(3000, 4000), 'image/jpeg'), { width: 3000, height: 4000 })  // JPEG
  assert.deepEqual(peekImageDimensions(webpHeader('VP8X', 1200, 1600), 'image/webp'), { width: 1200, height: 1600 })  // WebP VP8X
  assert.deepEqual(peekImageDimensions(webpHeader('VP8L', 1200, 1600), 'image/webp'), { width: 1200, height: 1600 })  // WebP VP8L
  assert.deepEqual(peekImageDimensions(webpHeader('VP8 ', 1200, 1600), 'image/webp'), { width: 1200, height: 1600 })  // WebP VP8
  assert.equal(peekImageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), 'image/jpeg'), null)  // JPEG terpotong: null
  assert.equal(peekImageDimensions(Buffer.alloc(40), 'image/webp'), null)  // WebP kosong: null
})

// Perilaku: gambar JPEG/WebP raksasa atau tak terbaca tidak dibuka di browser pembaca QR.
test('qr-decoder: gambar JPEG/WebP raksasa atau tak terbaca tidak dibuka di Chromium', async () => {
  assert.equal(isBrowserDecodableSize(jpegWithSof(4032, 3024), 'image/jpeg'), true)  // ukuran foto ponsel wajar
  assert.equal(isBrowserDecodableSize(jpegWithSof(60000, 60000), 'image/jpeg'), false)  // terlalu besar
  assert.equal(isBrowserDecodableSize(jpegWithSof(12000, 12000), 'image/jpeg'), false, '144 MP melebihi batas piksel')  // terlalu banyak piksel
  assert.equal(isBrowserDecodableSize(webpHeader('VP8X', 16000, 16000), 'image/webp'), false)  // WebP raksasa
  assert.equal(isBrowserDecodableSize(Buffer.alloc(40), 'image/webp'), false)  // tak terbaca

  // Jalur penuh: tanpa batas dimensi ini Chromium akan dicoba; dengan batas, hasilnya kosong tanpa meluncurkan apa pun.
  const started = Date.now()
  const res = await decodeQrUrlsFromImage(jpegWithSof(60000, 60000), 'image/jpeg')  // JPEG raksasa
  assert.deepEqual(res.urls, [])  // tidak ada tautan
  assert.equal(res.method, 'none')  // metode none
  assert.ok(Date.now() - started < 2000)  // selesai cepat
})
