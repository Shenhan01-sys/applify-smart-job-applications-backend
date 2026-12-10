// Tes integrasi untuk services/approval-claim-recovery.ts (getClaimStatuses, resolveLockedClaim) dan route POST /api/approvals/claim-statuses dan /:id/resolve-claim.
// Konsep: klaim kirim (approval_submit_claims) adalah kunci agar satu persetujuan tidak dikirim dua kali. Tes ini menjamin klaim yang macet bisa dipulihkan tanpa menghapus klaim lama dan tanpa kirim ganda.
// Database dipalsukan dengan makeExtensionTestDb (tabel di memori, bisa meniru kunci unik dan tabel yang gagal). Padanan Laravel: feature test dengan RefreshDatabase. Jalankan: npx tsx --test tests/approval-claim-recovery.test.ts
import test from 'node:test'  // node:test default export (padanan PHPUnit)
import assert from 'node:assert/strict'  // Pengecekan strict ===
import Fastify from 'fastify'  // Fastify tanpa server asli
import { approvalRoutes } from '../api/routes/approval.js'  // Plugin route persetujuan
import { getClaimStatuses, resolveLockedClaim } from '../services/approval-claim-recovery.js'  // Fungsi inti yang dites: status klaim dan pemulihan klaim macet
import { makeExtensionTestDb } from './extension-test-db.js'  // Pembuat database palsu bersama untuk tes ekstensi

const USER_ID = '11111111-2222-3333-4444-555555555555'  // Pengguna uji
const A1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // ID persetujuan 1 sampai 4 (UUID tetap)
const A2 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2'  // Konstanta data uji A2
const A3 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3'  // Konstanta data uji A3
const A4 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa4'  // Konstanta data uji A4

test('getClaimStatuses: membedakan locked_stuck vs in_progress vs submitted secara tepat', async () => {  // Tes: status klaim dibedakan tepat antara locked_stuck, in_progress, dan submitted
  const now = new Date('2026-11-23T12:10:00Z')  // Jam acuan tetap agar hasil tidak bergantung waktu sekarang
  const store = makeExtensionTestDb({  // Isi database palsu
    approval_submit_claims: [  // Klaim kirim per persetujuan
      { approval_request_id: A1, user_id: USER_ID, channel: 'worker', queue_job_id: 'q1', created_at: '2026-11-23T12:00:00Z' },
      { approval_request_id: A2, user_id: USER_ID, channel: 'worker', queue_job_id: 'q2', created_at: '2026-11-23T12:09:30Z' },
      { approval_request_id: A3, user_id: USER_ID, channel: 'extension', run_id: 'ext-1', created_at: '2026-11-23T12:05:00Z' },
      { approval_request_id: A4, user_id: USER_ID, channel: 'extension', run_id: 'ext-2', created_at: '2026-11-23T12:09:40Z' },
    ],
    automation_queue: [  // Antrean worker: q1 gagal, q2 masih diproses
      { id: 'q1', user_id: USER_ID, job_type: 'apply', status: 'failed', payload: { approval_request_id: A1 } },
      { id: 'q2', user_id: USER_ID, job_type: 'apply', status: 'processing', payload: { approval_request_id: A2 } },
    ],
    application_logs: [],  // Belum ada log aplikasi
  })

  const map = await getClaimStatuses(store.db, USER_ID, [A1, A2, A3, A4], now)  // Hitung status semua klaim
  assert.equal(map[A1].state, 'locked_stuck') // worker berhenti tanpa log kirim
  assert.equal(map[A2].state, 'in_progress')  // worker masih processing
  assert.equal(map[A3].state, 'locked_stuck') // ekstensi lewat 2 menit tanpa laporan
  assert.equal(map[A4].state, 'in_progress')  // ekstensi baru 20 detik
})

test('resolveLockedClaim: mark_sent & create_fresh_approval memulihkan tanpa pernah menghapus klaim lama', async () => {  // Tes: mark_sent dan create_fresh_approval memulihkan tanpa pernah menghapus klaim lama (bukti kirim tidak hilang)
  const now = new Date('2026-11-23T12:10:00Z')  // Jam acuan
  const store = makeExtensionTestDb({  // Database palsu
    approval_requests: [  // Dua persetujuan approved
      {
        id: A1,
        user_id: USER_ID,
        job_id: 'j1',
        application_id: 'app-1',
        job_title: 'BE',
        company: 'Acme',
        platform: 'greenhouse',
        cover_letter: 'Surat A1',
        answers: [],
        status: 'approved',  // Status approved
        expires_at: '2026-11-24T12:00:00Z',  // Belum kedaluwarsa
      },
      {
        id: A2,
        user_id: USER_ID,
        job_id: 'j2',
        application_id: 'app-2',
        job_title: 'FE',
        company: 'Beta',
        platform: 'lever',
        cover_letter: 'Surat A2',
        answers: [{ question: 'Why?', answer: 'Yes' }],
        status: 'approved',
        expires_at: '2026-11-24T12:00:00Z',
      },
    ],
    approval_submit_claims: [  // Klaim yang menempel pada dua persetujuan
      { approval_request_id: A1, user_id: USER_ID, channel: 'extension', run_id: 'r1', created_at: '2026-11-23T12:00:00Z' },
      { approval_request_id: A2, user_id: USER_ID, channel: 'worker', queue_job_id: 'q2', created_at: '2026-11-23T12:00:00Z' },
    ],
    ai_applications: [  // Aplikasi AI terkait
      { id: 'app-1', user_id: USER_ID, job_id: 'j1', status: 'ready' },
      { id: 'app-2', user_id: USER_ID, job_id: 'j2', status: 'draft' },
    ],
  })

  // 1. mark_sent
  const res1 = await resolveLockedClaim(store.db, USER_ID, A1, 'mark_sent', now)
  assert.equal(res1.ok, true)  // mark_sent berhasil
  assert.equal(res1.newApprovalId, null)  // Tidak membuat persetujuan baru
  assert.equal(store.tables.ai_applications[0].status, 'submitted')  // Aplikasi ditandai submitted
  assert.equal(store.tables.application_logs[0].status, 'success')  // Log sukses ditulis
  assert.equal(store.tables.approval_submit_claims.length, 2) // klaim lama TETAP dipertahankan

  // 2. create_fresh_approval
  const res2 = await resolveLockedClaim(store.db, USER_ID, A2, 'create_fresh_approval', now)
  assert.equal(res2.ok, true)  // create_fresh_approval berhasil
  assert.ok(res2.newApprovalId)  // Mengembalikan ID persetujuan baru
  assert.equal(store.tables.approval_submit_claims.length, 2) // klaim A2 TETAP dikunci selamanya
  assert.equal(store.tables.approval_requests.length, 3)  // Total persetujuan menjadi tiga
  const fresh = store.tables.approval_requests[2]  // Persetujuan baru ada di urutan ketiga
  assert.equal(fresh.status, 'pending')  // Persetujuan baru berstatus pending
  assert.equal(fresh.cover_letter, 'Surat A2')  // Surat disalin dari persetujuan lama
  assert.equal(store.tables.application_logs[1].details.reason, 'abandoned_locked_claim')  // Log mencatat alasan klaim ditinggalkan

  // HTTP route wiring check
  const app = Fastify()
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: USER_ID }  // Pengguna uji
  })
  await app.register(approvalRoutes, {  // Daftarkan route dengan db palsu
    prefix: '/api/approvals',
    db: store.db,
    guard: { checkActionRateLimit: async () => {} },  // Pembatas laju selalu lolos
  })
  const httpClaims = await app.inject({  // Permintaan palsu ke claim-statuses
    method: 'POST',
    url: '/api/approvals/claim-statuses',
    payload: { approval_ids: [A1, A2] },
  })
  assert.equal(httpClaims.statusCode, 200)  // 200 OK
  assert.equal(httpClaims.json().claims[A1].state, 'submitted')  // Klaim A1 berstatus submitted
  // Sesudah create_fresh_approval klaim lama dihitung selesai ('abandoned'), bukan lagi 'locked_stuck'.
  assert.equal(httpClaims.json().claims[A2].state, 'abandoned')
})

function seedApproval(id: string, extra: Record<string, unknown> = {}) {  // Pembuat baris persetujuan uji; extra menimpa kolom
  return {  // Baris dasar
    id,
    user_id: USER_ID,
    job_id: `job-${id.slice(-1)}`,
    application_id: `app-${id.slice(-1)}`,
    job_title: 'BE',
    company: 'Acme',
    platform: 'greenhouse',  // Platform greenhouse
    cover_letter: 'Surat',
    answers: [],
    status: 'approved',  // Status approved
    expires_at: '2026-11-24T12:00:00Z',  // Berlaku sampai besok
    ...extra,
  }
}

const NOW = new Date('2026-11-23T12:10:00Z')  // Waktu acuan tetap untuk semua tes di bawah

test('resolveLockedClaim: klaim in_progress ditolak 409 untuk kedua jalan pulih dan tidak menulis apa pun', async () => {  // Tes: klaim in_progress (worker masih jalan) ditolak 409 untuk kedua cara pemulihan dan tidak menulis apa pun
  const store = makeExtensionTestDb({  // Database palsu
    approval_requests: [seedApproval(A1), seedApproval(A2)],  // Dua persetujuan
    approval_submit_claims: [
      // worker masih memproses antrean
      { approval_request_id: A1, user_id: USER_ID, channel: 'worker', queue_job_id: 'q1', created_at: '2026-11-23T12:00:00Z' },
      // ekstensi baru 20 detik lalu
      { approval_request_id: A2, user_id: USER_ID, channel: 'extension', run_id: 'r2', created_at: '2026-11-23T12:09:40Z' },
    ],
    automation_queue: [{ id: 'q1', user_id: USER_ID, job_type: 'apply', status: 'processing', payload: { approval_request_id: A1 } }],  // Antrean masih processing
    ai_applications: [{ id: 'app-1', user_id: USER_ID, status: 'ready' }, { id: 'app-2', user_id: USER_ID, status: 'ready' }],  // Aplikasi masih ready
  })

  for (const id of [A1, A2]) {  // Untuk tiap persetujuan
    for (const resolution of ['mark_sent', 'create_fresh_approval'] as const) {  // Untuk kedua cara pemulihan
      await assert.rejects(  // Harus ditolak
        () => resolveLockedClaim(store.db, USER_ID, id, resolution, NOW),  // Panggil pemulihan
        (err: any) => err.statusCode === 409 && err.code === 'claim_in_progress'  // Galat 409 dengan kode claim_in_progress
      )
    }
  }
  assert.equal(store.tables.approval_requests.length, 2) // tidak ada persetujuan baru
  assert.equal(store.tables.application_logs.length, 0) // tidak ada log
  assert.equal(store.tables.ai_applications[0].status, 'ready')  // Status aplikasi tidak berubah
  assert.equal(store.tables.approval_submit_claims.length, 2)  // Klaim tidak berkurang
})

test('resolveLockedClaim: sesudah create_fresh_approval klaim selesai; ulangan dijawab 409 dan tidak membuat persetujuan baru', async () => {  // Tes: sesudah create_fresh_approval klaim dianggap selesai; ulangan dijawab 409 dan tidak membuat persetujuan ganda
  const store = makeExtensionTestDb(  // Database palsu dengan kunci unik (meniru UNIQUE di Postgres)
    {
      approval_requests: [seedApproval(A1)],
      approval_submit_claims: [{ approval_request_id: A1, user_id: USER_ID, channel: 'worker', queue_job_id: 'q1', created_at: '2026-11-23T12:00:00Z' }],
    },
    { uniqueKeys: { approval_submit_claims: 'approval_request_id', approval_requests: 'id' } }  // Daftar kolom unik per tabel
  )

  const first = await resolveLockedClaim(store.db, USER_ID, A1, 'create_fresh_approval', NOW)  // Pemulihan pertama
  assert.ok(first.newApprovalId)  // Persetujuan baru terbentuk
  assert.equal(store.tables.approval_requests.length, 2)  // Sekarang dua persetujuan

  const states = await getClaimStatuses(store.db, USER_ID, [A1], NOW)  // Status klaim sesudah pemulihan
  assert.equal(states[A1].state, 'abandoned') // banner hilang

  for (const resolution of ['create_fresh_approval', 'create_fresh_approval', 'mark_sent'] as const) {  // Tiga percobaan ulang
    await assert.rejects(  // Semuanya harus ditolak
      () => resolveLockedClaim(store.db, USER_ID, A1, resolution, NOW),  // Panggil pemulihan
      (err: any) => err.statusCode === 409 && err.code === 'already_resolved'  // 409 already_resolved
    )
  }
  assert.equal(store.tables.approval_requests.length, 2) // tetap satu persetujuan baru
  assert.equal(store.tables.application_logs.filter((l) => l.details?.reason === 'abandoned_locked_claim').length, 1)  // Log ditinggalkan hanya satu
  assert.equal(store.tables.approval_submit_claims.length, 1) // klaim lama tidak pernah dihapus
})

test('resolveLockedClaim: dua permintaan create_fresh_approval paralel hanya menghasilkan satu persetujuan baru', async () => {  // Tes: dua permintaan create_fresh_approval paralel hanya menghasilkan satu persetujuan baru (mencegah balapan)
  const store = makeExtensionTestDb(  // Database palsu dengan kunci unik
    {
      approval_requests: [seedApproval(A1)],
      approval_submit_claims: [{ approval_request_id: A1, user_id: USER_ID, channel: 'worker', created_at: '2026-11-23T12:00:00Z' }],
    },
    { uniqueKeys: { approval_submit_claims: 'approval_request_id', approval_requests: 'id' } }  // Kunci unik pada klaim dan persetujuan
  )
  const results = await Promise.allSettled([  // Dua panggilan jalan bersamaan (Promise.allSettled menunggu semuanya)
    resolveLockedClaim(store.db, USER_ID, A1, 'create_fresh_approval', NOW),
    resolveLockedClaim(store.db, USER_ID, A1, 'create_fresh_approval', NOW),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)  // Hanya satu yang berhasil
  const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult  // Ambil yang ditolak
  assert.equal((rejected.reason as any).statusCode, 409)  // Ditolak dengan 409
  assert.equal(store.tables.approval_requests.length, 2)  // Hanya satu persetujuan baru
})

test('resolveLockedClaim: sudah ada log kirim -> 409; klaim milik pengguna lain tidak ditemukan', async () => {  // Tes: sudah ada log kirim maka 409; klaim milik pengguna lain tidak ditemukan
  const store = makeExtensionTestDb({  // Database palsu
    approval_requests: [seedApproval(A1), seedApproval(A2, { user_id: 'other-user' })],  // Persetujuan A2 milik pengguna lain
    approval_submit_claims: [
      { approval_request_id: A1, user_id: USER_ID, channel: 'worker', created_at: '2026-11-23T12:00:00Z' },
      { approval_request_id: A2, user_id: 'other-user', channel: 'worker', created_at: '2026-11-23T12:00:00Z' },
    ],
    application_logs: [{ user_id: USER_ID, status: 'success', details: { approval_request_id: A1 } }],  // Log sukses untuk A1
  })
  await assert.rejects(() => resolveLockedClaim(store.db, USER_ID, A1, 'create_fresh_approval', NOW), (e: any) => e.statusCode === 409 && e.code === 'already_logged')  // A1: ditolak karena sudah ada log
  await assert.rejects(() => resolveLockedClaim(store.db, USER_ID, A2, 'mark_sent', NOW), (e: any) => e.statusCode === 404)  // A2: milik orang lain, tidak ditemukan
})

test('getClaimStatuses: bukti tidak terbaca (log atau antrean gagal) tidak pernah dinyatakan locked_stuck', async () => {  // Tes: bukti yang tidak terbaca (tabel gagal) tidak pernah dinyatakan locked_stuck, tetap in_progress (aman)
  const claims = [{ approval_request_id: A1, user_id: USER_ID, channel: 'worker', created_at: '2026-11-23T12:00:00Z' }]  // Satu klaim worker
  for (const failing of ['application_logs', 'automation_queue']) {  // Ulangi untuk dua tabel bukti
    const store = makeExtensionTestDb({ approval_submit_claims: claims }, { failTables: { [failing]: { code: 'XX000', message: 'boom' } } })  // Paksa tabel itu gagal dengan galat Postgres
    const map = await getClaimStatuses(store.db, USER_ID, [A1], NOW)  // Hitung status
    assert.equal(map[A1].state, 'in_progress', failing)  // Tetap in_progress
  }
})

test('resolve-claim (HTTP): klaim in_progress 409, klaim macet pulih sekali, ulangan 409', async () => {  // Tes HTTP: klaim in_progress 409, klaim macet pulih sekali, ulangan 409
  const store = makeExtensionTestDb(  // Database palsu
    {
      approval_requests: [seedApproval(A1), seedApproval(A2)],
      approval_submit_claims: [  // Dua klaim worker
        { approval_request_id: A1, user_id: USER_ID, channel: 'worker', queue_job_id: 'q1', created_at: '2026-11-23T12:00:00Z' },
        { approval_request_id: A2, user_id: USER_ID, channel: 'worker', queue_job_id: 'q2', created_at: '2026-11-23T12:00:00Z' },
      ],
      automation_queue: [{ id: 'q1', user_id: USER_ID, job_type: 'apply', status: 'processing', payload: { approval_request_id: A1 } }],  // Antrean q1 masih berjalan
    },
    { uniqueKeys: { approval_submit_claims: 'approval_request_id', approval_requests: 'id' } }
  )
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: USER_ID }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: store.db, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route
  const post = (id: string, resolution: string) =>  // Pembantu: POST resolve-claim
    app.inject({ method: 'POST', url: `/api/approvals/${id}/resolve-claim`, payload: { resolution } })

  const busy = await post(A1, 'create_fresh_approval')  // Klaim A1 masih jalan
  assert.equal(busy.statusCode, 409)  // 409
  assert.equal(busy.json().code, 'claim_in_progress')  // Kode claim_in_progress

  const ok = await post(A2, 'create_fresh_approval')  // Klaim A2 macet
  assert.equal(ok.statusCode, 200)  // 200 OK
  assert.ok(ok.json().newApprovalId)  // Persetujuan baru terbentuk

  const again = await post(A2, 'create_fresh_approval')  // Ulangan untuk A2
  assert.equal(again.statusCode, 409)  // 409
  assert.equal(again.json().code, 'already_resolved')  // Kode already_resolved
  assert.equal(store.tables.approval_requests.length, 3)  // Total tiga persetujuan
})

test('getClaimStatuses: persetujuan yang diganti atau ditutup pengguna jadi abandoned atau closed, juga tanpa baris klaim', async () => {  // Tes: persetujuan yang diganti atau ditutup pengguna jadi abandoned atau closed
  const store = makeExtensionTestDb({  // Database palsu
    approval_submit_claims: [{ approval_request_id: A4, user_id: USER_ID, channel: 'worker', queue_job_id: 'q4', created_at: '2026-11-23T12:00:00Z' }],  // Klaim untuk A4
    automation_queue: [],
    application_logs: [  // Log aplikasi
      // A1: kirim belum terkonfirmasi lalu pengguna menyatakan belum terkirim (tanpa klaim): diganti.
      { user_id: USER_ID, status: 'submit_unverified', details: { approval_request_id: A1 } },
      { user_id: USER_ID, status: 'incomplete', details: { approval_request_id: A1, reason: 'user_not_sent' } },  // A1: pengguna memilih tidak terkirim
      // A2: ditutup pengguna, tanpa klaim.
      { user_id: USER_ID, status: 'incomplete', details: { approval_request_id: A2, reason: 'user_closed' } },
      // A3: log success mengalahkan penutupan yang datang belakangan.
      { user_id: USER_ID, status: 'success', details: { approval_request_id: A3 } },
      { user_id: USER_ID, status: 'incomplete', details: { approval_request_id: A3, reason: 'user_closed' } },  // A3: pengguna menutup
      // A4: klaim macet lalu ditutup: closed, bukan locked_stuck.
      { user_id: USER_ID, status: 'incomplete', details: { approval_request_id: A4, reason: 'user_closed' } },
    ],
  })
  const map = await getClaimStatuses(store.db, USER_ID, [A1, A2, A3, A4], new Date('2026-11-23T12:10:00Z'))  // Hitung status
  assert.equal(map[A1].state, 'abandoned')  // A1 abandoned
  assert.equal(map[A2].state, 'closed')  // A2 closed
  assert.equal(map[A3].state, 'none') // success dibaca layar lewat daftar terkirim, bukan status klaim
  assert.equal(map[A4].state, 'closed')  // A4 closed
})

test('getClaimStatuses: kirim belum terkonfirmasi tanpa pernyataan pengguna tetap submitted', async () => {  // Tes: kirim belum terkonfirmasi tanpa pernyataan pengguna tetap submitted
  const store = makeExtensionTestDb({  // Database palsu
    approval_submit_claims: [{ approval_request_id: A1, user_id: USER_ID, channel: 'worker', queue_job_id: 'q1', created_at: '2026-11-23T12:00:00Z' }],
    automation_queue: [],
    application_logs: [{ user_id: USER_ID, status: 'submit_unverified', details: { approval_request_id: A1 } }],  // Log submit_unverified
  })
  const map = await getClaimStatuses(store.db, USER_ID, [A1], new Date('2026-11-23T12:10:00Z'))  // Hitung status
  assert.equal(map[A1].state, 'submitted')  // Tetap submitted
})

test('resolveLockedClaim mark_sent: log success ditandai manual dan confirmed_by user, bukan konfirmasi sistem', async () => {  // Tes: mark_sent menulis log sukses bertanda manual, dikonfirmasi pengguna (bukan konfirmasi sistem)
  const store = makeExtensionTestDb({  // Database palsu
    approval_requests: [seedApproval(A1)],
    approval_submit_claims: [{ approval_request_id: A1, user_id: USER_ID, channel: 'worker', queue_job_id: 'q1', created_at: '2026-11-23T12:00:00Z' }],
    automation_queue: [{ id: 'q1', user_id: USER_ID, job_type: 'apply', status: 'failed', payload: { approval_request_id: A1 } }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, status: 'ready' }],
  })
  await resolveLockedClaim(store.db, USER_ID, A1, 'mark_sent', NOW)  // Panggil mark_sent
  const written = store.tables.application_logs[0]  // Log yang ditulis
  assert.equal(written.status, 'success')  // Status success
  assert.equal(written.details.manual, true)  // Ditandai manual
  assert.equal(written.details.confirmed_by, 'user')  // Dikonfirmasi oleh pengguna
  assert.equal(written.details.confirmed_from, 'locked_claim')  // Asal konfirmasi: klaim terkunci
})
