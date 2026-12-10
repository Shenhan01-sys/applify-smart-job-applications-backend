// Tes untuk services/stale-queue-jobs.ts: tugas antrean berstatus processing yang sudah mati tidak boleh menahan tombol Coba lagi, Tutup, Sudah terkirim, dan Lanjutkan di ekstensi.
// Jenis: unit (fungsi penilai dan penutup tugas basi) + integrasi ringan (rute /api/approvals lewat Fastify app.inject) dengan FakeDb dan database ekstensi palsu; tanpa jaringan.
// Bug yang dicegah: tugas macet membuat rute menjawab 409 "agen sudah bekerja" selamanya. Kini tugas tanpa detak (heartbeat) lewat batas waktu ditandai failed, sedangkan tugas yang masih berdetak tetap melindungi dari kirim ganda.
// Jalankan: npx tsx --test tests/stale-queue-jobs.test.ts. Padanan Laravel: job queue yang macet ditandai failed oleh scheduler (queue:prune-failed / retry_after), diuji dengan Carbon::setTestNow.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu generik di memori
import { makeExtensionTestDb } from './extension-test-db.js'  // database palsu khusus tes ekstensi (tabel antrean, persetujuan, log)
import { approvalRoutes } from '../api/routes/approval.js'  // rute persetujuan yang diuji
// Batas waktu, pesan, dan fungsi dari service yang diuji:
import {
  EXTENSION_PROCESSING_STALE_MS,  // batas basi tugas ekstensi (5 menit tanpa detak)
  WORKER_PROCESSING_STALE_MS,  // batas basi tugas worker (30 menit)
  STALE_EXTENSION_MESSAGE,  // pesan galat untuk tugas ekstensi basi
  STALE_WORKER_MESSAGE,  // pesan galat untuk tugas worker basi
  isStaleProcessingJob,  // penilai satu tugas basi atau tidak
  retireStaleApprovalJobs,  // penutup semua tugas basi milik satu persetujuan
  retireStaleApprovalJobsSafe,  // versi aman: galat database dicatat, tidak dilempar
} from '../services/stale-queue-jobs.ts'

/**
 * BL-001: tugas `processing` yang sudah mati tidak boleh menahan "Coba lagi", "Sudah terkirim", "Belum terkirim, ulangi",
 * "Tutup", dan "Lanjutkan di ekstensi" dengan 409 "Agent is already working". Bentuk baris mengikuti baris extension_apply
 * production (kolom diambil dari information_schema dan baris selesai 3 Des 2026): processed_at dan heartbeat_at terisi saat
 * diklaim, retry_count naik saat direklaim, tanpa kolom updated_at. Tidak ada baris `processing` yang macet di production saat
 * ini (dicek 4 Des 2026), jadi baris macetnya dibuat dari bentuk itu dengan heartbeat yang berhenti.
 */

const USER = 'e81361f2-2b72-4617-a950-2ab60087cea6'  // id pengguna uji
const OTHER_USER = '11111111-2222-3333-4444-555555555555'  // pengguna lain
const APPROVAL = 'a5907670-3c03-4b0f-bde1-4a253a77ef06'  // id persetujuan uji
const OTHER_APPROVAL = 'ea22461f-704f-4ef7-800e-e7bfea329a3d'  // persetujuan lain
const NOW = new Date('2026-12-03T10:00:00.000Z')  // waktu tetap uji
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString()  // pembantu: waktu NOW dikurangi m menit

// Pembantu: membuat baris tugas ekstensi macet; props over menimpa bawaan.
const extJob = (over: Record<string, any> = {}) => ({
  id: `ext-${Math.random()}`,
  user_id: USER,  // milik USER
  job_type: 'extension_apply',  // jenis tugas ekstensi
  status: 'processing',  // status processing
  payload: { approval_request_id: APPROVAL, job_id: 'job-1', approved: true },  // payload menunjuk persetujuan
  priority: 5,
  retry_count: 0,
  max_retries: 3,
  created_at: minutesAgo(30),  // dibuat 30 menit lalu
  processed_at: minutesAgo(29),  // diklaim 29 menit lalu
  heartbeat_at: minutesAgo(20),  // detak terakhir 20 menit lalu
  claimed_by: 'lease-1',  // penyewa tugas
  ...over,  // timpa bawaan
})
// Pembantu: tugas worker biasa: jenis apply tanpa detak dan tanpa penyewa.
const workerJob = (over: Record<string, any> = {}) =>
  extJob({ job_type: 'apply', heartbeat_at: null, claimed_by: null, processed_at: minutesAgo(45), created_at: minutesAgo(46), ...over })

// ---- isStaleProcessingJob: batas waktu ---------------------------------------------------------------------

// Perilaku: tugas ekstensi memakai heartbeat dengan batas 5 menit.
test('isStaleProcessingJob: ekstensi memakai heartbeat dengan batas 5 menit', () => {
  const now = NOW.getTime()  // waktu acuan
  assert.equal(EXTENSION_PROCESSING_STALE_MS, 5 * 60_000)  // batas 5 menit
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: minutesAgo(6) }), now), true)  // detak 6 menit lalu: basi
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: minutesAgo(4) }), now), false)  // detak 4 menit lalu: belum basi
  // Heartbeat baru mengalahkan processed_at yang lama: tugas panjang yang masih berdetak tidak dimatikan.
  assert.equal(isStaleProcessingJob(extJob({ processed_at: minutesAgo(90), heartbeat_at: minutesAgo(1) }), now), false)  // detak tidak ada tapi klaim terlalu lama: dinilai dari data lain
})

// Perilaku: tanpa heartbeat dipakai processed_at, lalu created_at.
test('isStaleProcessingJob: tanpa heartbeat dipakai processed_at, lalu created_at', () => {
  const now = NOW.getTime()
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: null, processed_at: minutesAgo(6) }), now), true)  // processed_at lama: basi
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: null, processed_at: minutesAgo(2) }), now), false)  // processed_at baru: belum basi
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: null, processed_at: null, created_at: minutesAgo(8) }), now), true)  // hanya created_at: dinilai dari situ
})

// Perilaku: worker tanpa heartbeat memakai batas 30 menit.
test('isStaleProcessingJob: worker tanpa heartbeat memakai batas 30 menit', () => {
  const now = NOW.getTime()
  assert.equal(WORKER_PROCESSING_STALE_MS, 30 * 60_000)  // batas 30 menit
  assert.equal(isStaleProcessingJob(workerJob({ processed_at: minutesAgo(31) }), now), true)  // 31 menit: basi
  assert.equal(isStaleProcessingJob(workerJob({ processed_at: minutesAgo(29) }), now), false)  // 29 menit: belum
  // 6 menit sudah mati untuk ekstensi tetapi masih wajar untuk worker.
  assert.equal(isStaleProcessingJob(workerJob({ processed_at: minutesAgo(6) }), now), false)  // 6 menit: belum basi walau lewat batas ekstensi
})

// Perilaku: bukan processing, tanpa tanda waktu, atau waktu rusak dinilai tidak basi.
test('isStaleProcessingJob: bukan processing, tanpa tanda waktu, atau waktu rusak: tidak dianggap mati (gagal tertutup)', () => {
  const now = NOW.getTime()
  for (const status of ['pending', 'completed', 'failed']) {  // status lain tidak pernah basi
    assert.equal(isStaleProcessingJob(extJob({ status, heartbeat_at: minutesAgo(60) }), now), false, status)  // walau detak lama
  }
  assert.equal(isStaleProcessingJob({ job_type: 'apply', status: 'processing' }, now), false)  // tanpa tanda waktu sama sekali
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: 'bukan tanggal', processed_at: null, created_at: null }), now), false)  // tanggal rusak
})

// ---- retireStaleApprovalJobs ------------------------------------------------------------------------------

// Perilaku: tugas ekstensi macet ditandai failed dengan pesan, completed_at, tanpa kolom updated_at; pengaman kirim ganda tidak ikut hilang.
test('retireStaleApprovalJobs: tugas ekstensi macet ditandai failed dengan pesan jelas, tanpa kolom updated_at, klaim kirim tidak disentuh', async () => {
  const stuck = extJob({ id: 'stuck' })  // tugas macet
  const db = new FakeDb({  // database dengan antrean dan klaim kirim
    automation_queue: [stuck],  // antrean
    approval_submit_claims: [{ approval_request_id: APPROVAL, user_id: USER, channel: 'extension', created_at: minutesAgo(29) }],  // klaim kirim persetujuan
  })
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)  // satu tugas ditutup
  const row = db.rows('automation_queue')[0]  // baris antrean
  assert.equal(row.status, 'failed')  // status failed
  assert.equal(row.completed_at, NOW.toISOString())  // waktu selesai = sekarang
  assert.equal(row.error_message, STALE_EXTENSION_MESSAGE)  // pesan basi ekstensi
  assert.equal('updated_at' in row, false, 'production tidak punya kolom updated_at di automation_queue')  // production tidak punya kolom updated_at
  assert.equal(db.rows('approval_submit_claims').length, 1, 'pengaman satu-persetujuan-satu-kiriman tetap utuh')  // klaim kirim tetap ada sebagai pengaman
  const update = db.writes.find((w) => w.op === 'update')  // ambil operasi update
  assert.deepEqual(Object.keys(update!.payload).sort(), ['completed_at', 'error_message', 'status'])  // hanya kolom yang ada di production yang ditulis
})

// Perilaku: tugas worker macet lebih dari 30 menit ditandai failed.
test('retireStaleApprovalJobs: tugas worker macet > 30 menit ditandai failed dengan pesan worker', async () => {
  const db = new FakeDb({ automation_queue: [workerJob({ id: 'w' })] })  // database dengan satu tugas worker
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)  // satu ditutup
  assert.equal(db.rows('automation_queue')[0].status, 'failed')  // status failed
  assert.equal(db.rows('automation_queue')[0].error_message, STALE_WORKER_MESSAGE)  // pesan basi worker
})

// Perilaku: tugas yang masih hidup, pending, selesai, milik persetujuan lain, milik pengguna lain, worker segar, atau jenis lain tidak disentuh.
test('retireStaleApprovalJobs: yang masih hidup, pending, selesai, milik persetujuan atau pengguna lain tidak disentuh', async () => {
  const keep = [  // tujuh tugas yang harus dibiarkan
    extJob({ id: 'alive', heartbeat_at: minutesAgo(2) }),  // masih berdetak
    extJob({ id: 'pending', status: 'pending', heartbeat_at: null, processed_at: null }),  // pending
    extJob({ id: 'done', status: 'completed', heartbeat_at: null }),  // sudah selesai
    extJob({ id: 'other-approval', payload: { approval_request_id: OTHER_APPROVAL } }),  // milik persetujuan lain
    extJob({ id: 'other-user', user_id: OTHER_USER }),  // milik pengguna lain
    workerJob({ id: 'worker-fresh', processed_at: minutesAgo(10) }),  // worker belum lewat batas
    extJob({ id: 'email', job_type: 'email_apply' }),  // jenis email, bukan ekstensi
  ]
  const db = new FakeDb({ automation_queue: keep })  // database dengan tugas itu
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 0)  // tidak ada yang ditutup
  assert.deepEqual(db.rows('automation_queue').map((r) => r.status), keep.map((r) => r.status))  // status tidak berubah
  assert.equal(db.writes.length, 0)  // tidak ada penulisan
})

// Perilaku: heartbeat yang tiba di antara pembacaan dan penulisan membatalkan penutupan (tugas tidak jadi dimatikan).
test('retireStaleApprovalJobs: heartbeat yang tiba di antara pembacaan dan penulisan menyelamatkan barisnya', async () => {
  const db = new FakeDb({ automation_queue: [extJob({ id: 'x' })] })  // satu tugas macet
  const origFrom = db.from.bind(db)  // simpan from asli
  let calls = 0  // penghitung panggilan
  ;(db as any).from = (table: string) => {  // bungkus from untuk menyisipkan detak baru
    // Panggilan kedua ke automation_queue adalah UPDATE: ekstensi mengirim heartbeat tepat sebelum itu.
    if (table === 'automation_queue' && ++calls === 2) db.rows('automation_queue')[0].heartbeat_at = NOW.toISOString()  // pada pembacaan kedua tugas tiba-tiba berdetak
    return origFrom(table)  // lanjutkan ke from asli
  }
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 0)  // tidak ada yang ditutup
  assert.equal(db.rows('automation_queue')[0].status, 'processing')  // tugas tetap processing
})

// Perilaku: database tanpa kolom heartbeat_at (migrasi belum diterapkan) tetap bisa menutup tugas macet.
test('retireStaleApprovalJobs: database tanpa kolom heartbeat_at (migrasi belum jalan) memakai processed_at', async () => {
  const row = extJob({ id: 'old-schema', processed_at: minutesAgo(12) })  // tugas lama tanpa kolom detak
  delete (row as any).heartbeat_at  // hapus kolom detak
  const db = new FakeDb({ automation_queue: [row] })  // database dengan tugas itu
  const origFrom = db.from.bind(db)  // simpan from asli
  ;(db as any).from = (table: string) => {  // bungkus from
    const q = origFrom(table) as any  // tabel asli
    if (table !== 'automation_queue') return q  // selain antrean langsung asli
    const select = q.select.bind(q)  // simpan select asli
    q.select = (cols?: string, opts?: any) => {  // ganti select
      if (typeof cols === 'string' && cols.includes('heartbeat_at')) {  // bila memilih kolom detak
        // PostgREST menolak kolom yang tidak ada.
        q.then = (ok: any) => Promise.resolve({ data: null, error: { code: '42703', message: 'column automation_queue.heartbeat_at does not exist' } }).then(ok)  // balas galat kolom tidak ada
        return q  // hentikan di sini
      }
      return select(cols, opts)  // selain itu lanjut asli
    }
    return q
  }
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)  // tetap satu ditutup
  assert.equal(db.rows('automation_queue')[0].status, 'failed')  // status failed
})

// Perilaku: versi Safe mencatat galat database dengan peringatan dan tidak melempar.
test('retireStaleApprovalJobsSafe: galat database dicatat, tidak dilempar, dan tidak ada yang ditulis', async () => {
  const db = new FakeDb({ automation_queue: [extJob()] })  // database dengan satu tugas
  db.failOn('automation_queue', 'select', 'db mati')  // paksa select gagal
  const warn = console.warn  // simpan console.warn asli
  const logged: string[] = []  // penampung log
  console.warn = (...a: unknown[]) => void logged.push(a.join(' '))  // ganti console.warn
  try {  // try/finally pulihkan warn
    assert.equal(await retireStaleApprovalJobsSafe(db, USER, APPROVAL, NOW), 0)  // hasil 0, tidak melempar
  } finally {
    console.warn = warn  // pulihkan console.warn
  }
  assert.equal(logged.length, 1)  // satu peringatan tercatat
  assert.equal(db.rows('automation_queue')[0].status, 'processing')  // tugas tidak berubah
})

// ---- Rute: semua tindakan kartu tidak lagi dijawab 409 agent_working oleh tugas mati ---------------------------

// Pembantu: baris persetujuan siap kirim lewat ekstensi.
const seedApproval = (over: Record<string, any> = {}) => ({
  id: APPROVAL,
  user_id: USER,
  job_id: 'job-1',  // id lowongan
  application_id: 'app-1',
  job_title: 'Senior Product Designer',  // judul
  company: 'Amar Bank',
  platform: 'extension',
  apply_channel: 'extension',  // saluran ekstensi
  cover_letter: 'Surat',
  answers: [],
  status: 'approved',  // status approved
  expires_at: '2999-01-01T00:00:00.000Z',  // belum kedaluwarsa
  ...over,  // timpa bawaan
})

// Rute memakai jam sungguhan (new Date()), jadi baris rute dibuat relatif terhadap jam sungguhan, bukan NOW tetap.
const realAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()  // pembantu: waktu nyata dikurangi m menit
const stuckExt = (over: Record<string, any> = {}) =>  // pembantu: tugas ekstensi macet dengan waktu nyata
  extJob({ created_at: realAgo(30), processed_at: realAgo(29), heartbeat_at: realAgo(20), ...over })

// Pembantu: bangun aplikasi dengan rute persetujuan dan database ekstensi palsu berisi persetujuan dan aplikasi.
async function routeApp(tables: Record<string, any[]>) {
  const store = makeExtensionTestDb({  // database palsu
    approval_requests: [seedApproval()],  // persetujuan uji
    ai_applications: [{ id: 'app-1', user_id: USER, status: 'ready' }],  // lamaran uji
    ...tables,  // tabel tambahan dari pemanggil
  })
  const app = Fastify()  // aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // pengait pengguna
    req.user = { id: USER }  // pengguna login palsu
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: store.db, guard: { checkActionRateLimit: async () => {} } })  // daftarkan rute persetujuan
  return { app, store }  // kembalikan app dan store
}

// Perilaku: POST /close menutup tugas ekstensi macet lebih dulu; dulu 409 selamanya.
test('POST /close: tugas ekstensi macet tidak lagi menahan Tutup (sebelumnya 409 agent_working)', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })  // tugas macet
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/close` })  // kirim permintaan tutup
  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  assert.equal(store.tables.automation_queue[0].status, 'failed')  // tugas ditutup
  assert.equal(store.tables.application_logs.at(-1)?.details?.reason, 'user_closed')  // log mencatat alasan tutup oleh pengguna
})

// Perilaku: POST /mark-sent menutup tugas macet lalu mencatat sukses.
test('POST /mark-sent: tugas ekstensi macet tidak lagi menahan Sudah terkirim', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })  // tugas macet
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/mark-sent` })  // kirim permintaan
  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  assert.equal(store.tables.automation_queue[0].status, 'failed')  // tugas ditutup
  assert.equal(store.tables.application_logs.at(-1)?.status, 'success')  // log sukses
})

// Perilaku: POST /not-sent menutup tugas macet lalu membuat persetujuan baru.
test('POST /not-sent: tugas ekstensi macet tidak lagi menahan Belum terkirim, ulangi', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })  // tugas macet
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/not-sent` })  // kirim permintaan
  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  assert.equal(store.tables.automation_queue[0].status, 'failed')  // tugas ditutup
  assert.ok(res.json().new_approval_id)  // persetujuan baru dibuat
})

// Perilaku: POST /rerun menutup tugas macet dan memasukkan tugas baru ke antrean.
test('POST /rerun: tugas ekstensi macet ditutup, tugas baru masuk antrean (sebelumnya 409)', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })  // tugas macet
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/rerun` })  // kirim permintaan
  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  const rows = store.tables.automation_queue  // isi antrean
  assert.equal(rows.find((r: any) => r.id === 'stuck').status, 'failed')  // tugas lama failed
  const fresh = rows.find((r: any) => r.id !== 'stuck')  // tugas baru
  assert.equal(fresh.job_type, 'extension_apply')  // jenis tugas ekstensi
  assert.equal(fresh.status, 'pending')  // menunggu giliran
})

// Perilaku: tugas ekstensi yang masih berdetak tetap menahan keempat tindakan dengan 409 (melindungi dari kirim ganda).
test('tugas ekstensi yang masih berdetak tetap menahan semua tindakan kartu dengan 409 (tidak ada kiriman ganda)', async () => {
  const live = stuckExt({ id: 'live', heartbeat_at: realAgo(1), processed_at: realAgo(10) })  // tugas hidup
  for (const action of ['rerun', 'close', 'mark-sent', 'not-sent'] as const) {  // empat tindakan
    const { app, store } = await routeApp({ automation_queue: [{ ...live }] })  // aplikasi baru tiap tindakan
    const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/${action}` })  // kirim tindakan
    assert.equal(res.statusCode, 409, `${action}: ${res.body}`)  // harus 409
    assert.equal(store.tables.automation_queue.length, 1, action)  // antrean tidak berubah
    assert.equal(store.tables.automation_queue[0].status, 'processing', action)  // tugas tetap processing
  }
})

// ---- BL-008: tugas extension_apply pending nyasar ("Gagal membuka tab.") tidak menahan kartu /approvals ----

// Perilaku: tugas extension_apply pending nyasar (gagal membuka tab, tak dijadwalkan ulang) ditutup, sedangkan percobaan ulang yang baru tidak.
test('BL-008 retireStaleApprovalJobs: tugas extension_apply pending nyasar > 5 menit dengan "Gagal membuka tab." ditutup tanpa updated_at', async () => {
  const strayPending = extJob({  // tugas pending nyasar yang lama
    id: 'stray-pending',
    status: 'pending',  // pending
    retry_count: 0,
    max_retries: 3,  // sudah maksimal percobaan
    error_message: 'Gagal membuka tab.',  // pesan gagal sebelumnya
    created_at: minutesAgo(20),  // dibuat 20 menit lalu
    scheduled_at: minutesAgo(19),  // dijadwalkan 19 menit lalu
    processed_at: null,
    heartbeat_at: null,
    claimed_by: null,
  })
  const freshRetry = extJob({  // percobaan ulang yang masih baru
    id: 'fresh-retry',
    status: 'pending',
    retry_count: 0,
    max_retries: 3,
    error_message: 'Gagal membuka tab.',
    created_at: minutesAgo(1),  // dibuat 1 menit lalu
    scheduled_at: minutesAgo(0.5),  // dijadwalkan sebentar lagi
    processed_at: null,
    heartbeat_at: null,
    claimed_by: null,
  })
  const db = new FakeDb({ automation_queue: [strayPending, freshRetry] })  // database dengan dua tugas
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)  // hanya satu ditutup
  assert.equal(db.rows('automation_queue').find((r) => r.id === 'stray-pending')?.status, 'failed')  // yang lama failed
  assert.match(db.rows('automation_queue').find((r) => r.id === 'stray-pending')?.error_message, /Gagal membuka tab\./)  // pesan menyebut penutupan
  assert.equal('updated_at' in db.rows('automation_queue').find((r) => r.id === 'stray-pending')!, false)  // tanpa kolom updated_at
  assert.equal(db.rows('automation_queue').find((r) => r.id === 'fresh-retry')?.status, 'pending')  // yang baru tetap pending
})

// Perilaku: POST /rerun dan /close menutup tugas pending nyasar sehingga tidak memicu 409.
test('BL-008 POST /rerun & /close: tugas pending nyasar ("Gagal membuka tab.") ditutup sehingga kartu tidak macet 409', async () => {
  const stray = () =>  // pembantu: tugas nyasar baru
    extJob({
      id: 'stray',
      status: 'pending',  // pending
      retry_count: 0,  // tanpa percobaan
      max_retries: 3,
      error_message: 'Gagal membuka tab.',  // pesan gagal sebelumnya
      created_at: realAgo(20),  // dibuat 20 menit lalu
      scheduled_at: realAgo(19),
      processed_at: null,
      heartbeat_at: null,
      claimed_by: null,
    })

  const rerunCase = await routeApp({ automation_queue: [stray()] })  // aplikasi untuk rerun
  const rerunRes = await rerunCase.app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/rerun` })  // kirim rerun
  assert.equal(rerunRes.statusCode, 200, rerunRes.body)  // 200 OK
  assert.equal(rerunCase.store.tables.automation_queue.find((r: any) => r.id === 'stray').status, 'failed')  // tugas nyasar ditutup
  assert.equal(rerunCase.store.tables.automation_queue.filter((r: any) => r.status === 'pending').length, 1)  // tugas baru masuk

  const closeCase = await routeApp({ automation_queue: [stray()] })  // aplikasi untuk close
  const closeRes = await closeCase.app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/close` })  // kirim close
  assert.equal(closeRes.statusCode, 200, closeRes.body)  // 200 OK
  assert.equal(closeCase.store.tables.automation_queue[0].status, 'failed')  // tugas ditutup
})
