// Tes unit untuk services/rerun-guard.ts: decideRerun (keputusan murni) dan rerunApproval (menulis antrean) pada tombol "Jalankan ulang" persetujuan yang sudah disetujui.
// Yang dijamin: rerun hanya untuk persetujuan sah, belum kedaluwarsa, belum terkirim, tidak ada agen aktif, dan di bawah batas 20 job per persetujuan. Mencegah lamaran terkirim dobel atau antrean membengkak.
// Antrean dites dengan QueueService asli di atas FakeDb (tabel di memori), bukan Redis. Padanan Laravel: feature test dengan RefreshDatabase dan Queue::fake. Jalankan: npx tsx --test tests/approval-rerun.test.ts
import { test } from 'node:test'  // node:test (padanan PHPUnit)
import assert from 'node:assert/strict'  // Pengecekan strict
import { FakeDb } from './helpers/fakeDb.ts'  // Database palsu di memori
import { QueueService } from '../services/queue.service.ts'  // Layanan antrean asli (menulis ke tabel automation_queue)
import { ApprovalRequiredError } from '../services/queue-guard.ts'  // Galat bila persetujuan tidak sah saat diantrekan
import {
  MAX_RUNS_PER_APPROVAL,  // Batas jumlah job per persetujuan (20)
  decideRerun,  // Keputusan murni apakah rerun boleh
  fetchRerunFacts,  // Mengumpulkan fakta dari DB
  rerunApproval,  // Menjalankan rerun: cek lalu antre
  type RerunFacts,  // Tipe fakta yang dinilai
} from '../services/rerun-guard.ts'  // Sumber impor: ../services/rerun-guard.ts

/**
 * POST /api/approvals/:id/rerun: the decision is a pure function (decideRerun), the flow around it
 * (rerunApproval) runs here against a fake database. Nothing is sent and no network is used.
 */

const NOW = new Date('2026-11-23T10:00:00.000Z')  // Waktu acuan tetap
const FUTURE = '2026-11-23T11:00:00.000Z'  // Satu jam setelah acuan (belum kedaluwarsa)
const PAST = '2026-11-23T09:00:00.000Z'  // Satu jam sebelum acuan (sudah kedaluwarsa)

const facts = (over: Partial<RerunFacts> = {}, approval: Record<string, any> | null = {}): RerunFacts => ({  // Pembuat fakta uji; over menimpa hitungan
  approval: approval === null ? null : { status: 'approved', expires_at: FUTURE, job_id: 'j1', ...approval },  // Persetujuan approved yang belum kedaluwarsa
  now: NOW,  // Waktu sekarang tetap
  usedCount: 0,  // Belum ada log kirim
  activeCount: 0,  // Belum ada job aktif
  totalCount: 1,  // Satu job total (yang asli)
  ...over,
})

// ---- decideRerun: every branch ----------------------------------------------------------------------

test('decideRerun: persetujuan sah, belum terkirim, tidak ada job aktif, di bawah batas: ok', () => {  // Tes: persetujuan sah, belum terkirim, tanpa job aktif, di bawah batas: ok
  assert.deepEqual(decideRerun(facts()), { ok: true })  // Vonis ok
})

test('decideRerun: persetujuan tidak ada: 404', () => {  // Tes: persetujuan tidak ada menghasilkan 404
  assert.deepEqual(decideRerun(facts({}, null)), { ok: false, status: 404, error: 'Approval request not found' })  // Vonis 404
})

test('decideRerun: status selain approved: 409 "Approval is not approved"', () => {  // Tes: status selain approved menghasilkan 409
  for (const status of ['pending', 'rejected', 'expired', undefined, null]) {  // Untuk tiap status tidak sah
    assert.deepEqual(decideRerun(facts({}, { status })), {  // Vonis 409
      ok: false, status: 409, error: 'Approval is not approved',
    })
  }
})

test('decideRerun: kedaluwarsa, kosong, atau tidak terbaca: 410', () => {  // Tes: kedaluwarsa, kosong, atau tidak terbaca menghasilkan 410
  for (const expires_at of [PAST, NOW.toISOString(), null, undefined, '', 'bukan tanggal']) {  // Untuk tiap nilai expires_at yang bermasalah
    const v = decideRerun(facts({}, { expires_at }))  // Hitung vonis
    assert.equal(v.ok, false, String(expires_at))  // Tidak ok
    assert.equal((v as any).status, 410, String(expires_at))  // Status 410
  }
})

test('decideRerun: satu milidetik sebelum kedaluwarsa masih lolos', () => {  // Tes: satu milidetik sebelum kedaluwarsa masih lolos (batas tepat)
  const expires_at = new Date(NOW.getTime() + 1).toISOString()  // Kedaluwarsa 1 ms lagi
  assert.deepEqual(decideRerun(facts({}, { expires_at })), { ok: true })  // Masih ok
})

test('decideRerun: tanpa job_id: 422', () => {  // Tes: tanpa job_id menghasilkan 422
  for (const job_id of [null, undefined, '']) {  // Untuk tiap job_id kosong
    const v = decideRerun(facts({}, { job_id }))  // Hitung vonis
    assert.equal(v.ok, false)  // Tidak ok
    assert.equal((v as any).status, 422)  // Status 422
  }
})

test('decideRerun: lamaran sudah terkirim (success atau submit_unverified): 409', () => {  // Tes: lamaran sudah terkirim (success atau submit_unverified) menghasilkan 409
  assert.deepEqual(decideRerun(facts({ usedCount: 1 })), {  // Vonis 409 already sent
    ok: false, status: 409, error: 'Application was already sent for this approval',
  })
})

test('decideRerun: agen sedang bekerja pada persetujuan ini: 409', () => {  // Tes: agen sedang bekerja pada persetujuan ini menghasilkan 409
  assert.deepEqual(decideRerun(facts({ activeCount: 1 })), {  // Vonis 409 agent working
    ok: false, status: 409, error: 'Agent is already working on this application',
  })
})

test('decideRerun: batas 20 job per persetujuan (1 asli + 19 ulang): 19 lolos, 20 ditolak 429', () => {  // Tes: batas 20 job per persetujuan; 19 lolos, 20 ditolak 429
  assert.equal(MAX_RUNS_PER_APPROVAL, 20)  // Konstanta batas 20
  assert.deepEqual(decideRerun(facts({ totalCount: 19 })), { ok: true })  // 19 masih lolos
  assert.deepEqual(decideRerun(facts({ totalCount: 20 })), {  // 20 ditolak
    ok: false, status: 429, error: 'Too many reruns for this approval',
  })
  assert.equal((decideRerun(facts({ totalCount: 40 })) as any).status, 429)  // 40 juga ditolak
})

test('decideRerun: urutan aturan. Terkirim mengalahkan aktif, aktif mengalahkan batas; status mengalahkan semuanya', () => {  // Tes: urutan aturan; terkirim mengalahkan aktif, aktif mengalahkan batas, status mengalahkan semuanya
  const all = { usedCount: 1, activeCount: 1, totalCount: MAX_RUNS_PER_APPROVAL + 3 }  // Semua kondisi menyala
  assert.equal((decideRerun(facts(all)) as any).error, 'Application was already sent for this approval')  // Terkirim menang
  assert.equal((decideRerun(facts({ ...all, usedCount: 0 })) as any).error, 'Agent is already working on this application')  // Aktif menang atas batas
  assert.equal((decideRerun(facts({ ...all, usedCount: 0, activeCount: 0 })) as any).status, 429)  // Batas saja: 429
  assert.equal((decideRerun(facts(all, { status: 'pending' })) as any).error, 'Approval is not approved')  // Status mengalahkan semuanya
  assert.equal((decideRerun(facts(all, { expires_at: PAST })) as any).status, 410)  // Kedaluwarsa menghasilkan 410
  assert.equal((decideRerun(facts(all, { job_id: null })) as any).status, 422)  // Tanpa job menghasilkan 422
})

// ---- fetchRerunFacts + rerunApproval against a fake database ------------------------------------------

// QueueService.addApprovedApplyJob checks expiry against the real clock, so the rows expire in year 2999.
const FAR_FUTURE = '2999-01-01T00:00:00.000Z'
const approvalRow = (over: Record<string, any> = {}) => ({  // Pembuat baris persetujuan uji (fixture)
  id: 'a1', user_id: 'u1', job_id: 'j1', application_id: 'app1', status: 'approved', expires_at: FAR_FUTURE, ...over,
})
const queueRow = (over: Record<string, any> = {}) => ({  // Pembuat baris antrean uji
  id: `q-${Math.random()}`, user_id: 'u1', job_type: 'apply', status: 'completed',  // Job apply yang sudah selesai
  payload: { approval_request_id: 'a1', job_id: 'j1', approved: true }, ...over,  // Payload menunjuk persetujuan a1
})
const logRow = (over: Record<string, any> = {}) => ({  // Pembuat baris log uji
  id: `l-${Math.random()}`, user_id: 'u1', action: 'apply', status: 'ready', details: { approval_request_id: 'a1' }, ...over,
})

const run = (db: FakeDb, userId = 'u1', id = 'a1') => rerunApproval(db, new QueueService(db), userId, id, NOW)  // Pembantu: jalankan rerun dengan QueueService asli di atas FakeDb

test('rerun sah: baris antrean apply baru dengan payload dari database, 200 dan queue_job_id', async () => {  // Tes: rerun sah menambah baris antrean apply baru dengan payload dari database, 200 dan queue_job_id
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow()],  // Satu persetujuan approved
    automation_queue: [queueRow()],  // Satu job lama
    application_logs: [logRow({ status: 'incomplete', details: { approval_request_id: 'a1', questions: ['q'] } })],  // Log lama incomplete
  })
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  assert.equal(res.body.success, true)  // Berhasil
  const queued = db.rows('automation_queue')  // Baris antrean
  assert.equal(queued.length, 2)  // Sekarang dua baris
  assert.equal(res.body.queue_job_id, queued[1].id)  // ID antrean di respons cocok dengan baris baru
  assert.equal(queued[1].job_type, 'apply')  // Jenis apply
  assert.equal(queued[1].status, 'pending')  // Status pending
  assert.deepEqual(queued[1].payload, {  // Payload dibangun dari database, bukan dari klien
    job_id: 'j1', application_id: 'app1', approval_request_id: 'a1', approved: true,
  })
  assert.equal(db.rows('approval_requests')[0].status, 'approved', 'status persetujuan tidak berubah')  // Status persetujuan tidak berubah
})

test('rerun: persetujuan tidak ada atau milik user lain: 404, tidak ada baris antrean', async () => {  // Tes: persetujuan tidak ada atau milik pengguna lain menghasilkan 404, tanpa baris antrean
  const db = new FakeDb({ approval_requests: [approvalRow({ user_id: 'u2' })] })  // Persetujuan milik u2
  assert.equal((await run(db)).status, 404)  // Pengguna u1: 404
  assert.equal((await run(db, 'u1', 'tidak-ada')).status, 404)  // ID tidak ada: 404
  assert.equal(db.rows('automation_queue').length, 0)  // Antrean kosong
})

test('rerun: status pending, rejected, atau expired: 409 "Approval is not approved"', async () => {  // Tes: status pending, rejected, atau expired menghasilkan 409
  for (const status of ['pending', 'rejected', 'expired']) {  // Untuk tiap status
    const db = new FakeDb({ approval_requests: [approvalRow({ status })] })  // Data awal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 409, status)  // 409
    assert.deepEqual(res.body, { error: 'Approval is not approved' })  // Isi galat persis
    assert.equal(db.rows('automation_queue').length, 0)  // Antrean kosong
  }
})

test('rerun: kedaluwarsa atau expires_at kosong: 410 dan baris persetujuan tidak diubah', async () => {  // Tes: kedaluwarsa atau expires_at kosong menghasilkan 410; baris persetujuan tidak diubah
  for (const expires_at of [PAST, null]) {  // Untuk dua nilai bermasalah
    const db = new FakeDb({ approval_requests: [approvalRow({ expires_at })] })  // Data awal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 410)  // 410
    assert.equal(db.rows('approval_requests')[0].status, 'approved')  // Status tetap approved
    assert.equal(db.writes.length, 0)  // Tidak ada tulisan
  }
})

test('rerun: tanpa job_id: 422', async () => {  // Tes: tanpa job_id menghasilkan 422
  const db = new FakeDb({ approval_requests: [approvalRow({ job_id: null })] })  // Persetujuan tanpa job_id
  assert.equal((await run(db)).status, 422)  // 422
  assert.equal(db.rows('automation_queue').length, 0)  // Antrean kosong
})

test('rerun: log success atau submit_unverified untuk persetujuan ini: 409 sudah terkirim', async () => {  // Tes: log success atau submit_unverified untuk persetujuan ini menghasilkan 409 sudah terkirim
  for (const status of ['success', 'submit_unverified']) {  // Untuk dua status
    const db = new FakeDb({ approval_requests: [approvalRow()], application_logs: [logRow({ status })] })  // Data awal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 409, status)  // 409
    assert.deepEqual(res.body, { error: 'Application was already sent for this approval' })  // Isi galat persis
    assert.equal(db.rows('automation_queue').length, 0)  // Antrean kosong
  }
})

test('rerun: log lain tidak menghalangi (status ready/incomplete/failed, persetujuan lain, user lain)', async () => {  // Tes: log lain tidak menghalangi (ready, incomplete, failed, persetujuan lain, pengguna lain)
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow()],
    application_logs: [
      logRow({ status: 'ready' }),
      logRow({ status: 'incomplete' }),
      logRow({ status: 'failed' }),
      logRow({ status: 'success', details: { approval_request_id: 'a-lain' } }),
      logRow({ status: 'success', user_id: 'u2' }),
    ],
  })
  assert.equal((await run(db)).status, 200)  // Tetap 200
})

test('rerun: job apply pending atau processing untuk persetujuan ini: 409 agen sedang bekerja', async () => {  // Tes: job apply pending atau processing menghasilkan 409 agen sedang bekerja
  for (const status of ['pending', 'processing']) {  // Untuk dua status aktif
    const db = new FakeDb({ approval_requests: [approvalRow()], automation_queue: [queueRow({ status })] })  // Data awal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 409, status)  // 409
    assert.deepEqual(res.body, { error: 'Agent is already working on this application' })  // Isi galat persis
    assert.equal(db.rows('automation_queue').length, 1)  // Tidak ada baris baru
  }
})

test('rerun: job aktif milik persetujuan lain, user lain, atau jenis lain tidak menghalangi', async () => {  // Tes: job aktif milik persetujuan lain, pengguna lain, atau jenis lain tidak menghalangi
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow()],
    automation_queue: [
      queueRow({ status: 'pending', payload: { approval_request_id: 'a-lain' } }),
      queueRow({ status: 'processing', user_id: 'u2' }),
      queueRow({ status: 'pending', job_type: 'email_apply' }),
      queueRow({ status: 'pending', payload: { job_id: 'j9' } }),
    ],
  })
  assert.equal((await run(db)).status, 200)  // Tetap 200
})

test('rerun: 20 job apply selesai atau gagal untuk persetujuan ini: 429; 19 masih boleh', async () => {  // Tes: 20 job selesai atau gagal menghasilkan 429; 19 masih boleh
  const runs = (n: number) =>  // Pembuat n job selesai atau gagal
    Array.from({ length: n }, (_, i) => queueRow({ status: i % 2 ? 'failed' : 'completed' }))
  const underLimit = new FakeDb({ approval_requests: [approvalRow()], automation_queue: runs(19) })  // 19 job: di bawah batas
  assert.equal((await run(underLimit)).status, 200)  // 200
  assert.equal(underLimit.rows('automation_queue').length, 20)  // Menjadi 20 baris

  const atLimit = new FakeDb({ approval_requests: [approvalRow()], automation_queue: runs(20) })  // 20 job: di batas
  const res = await run(atLimit)  // Jalankan
  assert.equal(res.status, 429)  // 429
  assert.deepEqual(res.body, { error: 'Too many reruns for this approval' })  // Isi galat persis
  assert.equal(atLimit.rows('automation_queue').length, 20)  // Tidak ada baris baru
})

test('rerun: baris antrean persetujuan lain dan user lain tidak dihitung ke batas', async () => {  // Tes: baris antrean persetujuan lain dan pengguna lain tidak dihitung ke batas
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow()],
    automation_queue: [
      ...Array.from({ length: 8 }, () => queueRow({ payload: { approval_request_id: 'a-lain' } })),
      ...Array.from({ length: 8 }, () => queueRow({ user_id: 'u2' })),
    ],
  })
  const facts = await fetchRerunFacts(db, 'u1', 'a1', NOW)  // Ambil fakta
  assert.equal(facts.totalCount, 0)  // Total 0
  assert.equal((await run(db)).status, 200)  // Rerun tetap 200
})

test('rerun: kesalahan database dijawab 500 generik tanpa teks galat, tidak ada baris antrean', async () => {  // Tes: galat database dijawab 500 generik tanpa teks galat; tidak ada baris antrean
  for (const [table, op] of [  // Empat kombinasi tabel dan operasi yang dipaksa gagal
    ['approval_requests', 'select'],
    ['application_logs', 'select'],
    ['automation_queue', 'select'],
    ['automation_queue', 'insert'],
  ] as const) {
    const db = new FakeDb({ approval_requests: [approvalRow()] })  // Data awal
    db.failOn(table, op, 'db mati')  // Paksa gagal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 500, `${table}.${op}`)  // 500
    assert.doesNotMatch(JSON.stringify(res.body), /db mati/) // teks galat database tidak sampai ke klien
    assert.equal((res.body as any).code, 'rerun_failed')  // Kode rerun_failed
    assert.equal(db.rows('automation_queue').length, 0)  // Antrean kosong
  }
})

test('rerun: persetujuan yang lapuk di antara pengecekan dan antrean dijawab 403, bukan 500', async () => {  // Tes: persetujuan lapuk di antara pengecekan dan antrean dijawab 403, bukan 500
  const db = new FakeDb({ approval_requests: [approvalRow()] })  // Data awal
  const queue = {  // Antrean palsu yang menolak
    addApprovedApplyJob: async () => {  // Meniru persetujuan kedaluwarsa saat antre
      throw new ApprovalRequiredError('approval request has expired')
    },
  }
  const res = await rerunApproval(db, queue, 'u1', 'a1', NOW)  // Jalankan
  assert.equal(res.status, 403)  // 403
  assert.equal((res.body as any).code, 'approval_required')  // Kode approval_required
})

test('rerun: kegagalan antrean lain dijawab 500 generik tanpa teks galat', async () => {  // Tes: kegagalan antrean lain dijawab 500 generik tanpa teks galat
  const db = new FakeDb({ approval_requests: [approvalRow()] })  // Data awal
  const queue = {  // Antrean palsu yang gagal
    addApprovedApplyJob: async () => {  // Melempar galat internal
      throw new Error('antrean penuh')
    },
  }
  const res = await rerunApproval(db, queue, 'u1', 'a1', NOW)  // Jalankan
  assert.equal(res.status, 500)  // 500
  assert.doesNotMatch(JSON.stringify(res.body), /antrean penuh/)  // Galat internal tidak bocor
  assert.equal((res.body as any).code, 'rerun_failed')  // Kode rerun_failed
})

test('rerun dua kali berturut-turut: yang kedua ditolak karena job pertama masih pending', async () => {  // Tes: rerun dua kali berturut-turut; yang kedua ditolak karena job pertama masih pending
  const db = new FakeDb({ approval_requests: [approvalRow()] })  // Data awal
  assert.equal((await run(db)).status, 200)  // Pertama: 200
  assert.equal((await run(db)).status, 409)  // Kedua: 409
  assert.equal(db.rows('automation_queue').length, 1)  // Hanya satu baris antrean
})

test('rerun: persetujuan yang ditutup atau diganti pengguna ditolak 409, supaya tidak terkirim dua kali', async () => {  // Tes: persetujuan yang ditutup atau diganti pengguna ditolak 409 supaya tidak terkirim dua kali
  for (const reason of ['user_closed', 'user_not_sent', 'abandoned_locked_claim']) {  // Untuk tiga alasan penutupan
    const db = new FakeDb({  // Data awal
      approval_requests: [approvalRow()],
      application_logs: [{ id: 'l1', user_id: 'u1', action: 'apply', status: 'incomplete', details: { approval_request_id: 'a1', reason } }],
    })
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 409, reason)  // 409
    assert.match(String((res.body as any).error), /closed or replaced/)  // Pesan menyebut closed or replaced
    assert.equal(db.rows('automation_queue').length, 0, reason)  // Antrean kosong
  }
})

test('decideRerun: resolvedCount menolak 409, log incomplete lain (misalnya no_fields_filled) tidak menghalangi', () => {  // Tes: resolvedCount menolak 409; log incomplete lain tidak menghalangi
  assert.equal((decideRerun(facts({ resolvedCount: 1 })) as any).status, 409)  // Ada yang ditutup: 409
  assert.deepEqual(decideRerun(facts({ resolvedCount: 0 })), { ok: true })  // Tidak ada: ok
})

// BL-001: tugas processing yang mati tidak menahan Coba lagi; yang masih hidup tetap menahan.
test('rerun: apply processing sejak lebih dari 30 menit (worker mati) ditutup dan rerun jalan, 200', async () => {
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow()],
    automation_queue: [queueRow({ id: 'q-mati', status: 'processing', processed_at: '2026-11-23T09:20:00.000Z', created_at: '2026-11-23T09:19:00.000Z' })],  // Job processing basi (sudah lama tanpa kabar)
  })
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  const rows = db.rows('automation_queue')  // Baris antrean
  assert.equal(rows.find((r) => r.id === 'q-mati')?.status, 'failed')  // Job basi ditandai failed
  assert.equal(rows.filter((r) => r.status === 'pending').length, 1)  // Satu job pending baru
})

test('rerun: apply processing baru 10 menit (worker masih bekerja) tetap 409, tidak ada baris baru', async () => {  // Tes: apply processing baru 10 menit (worker masih bekerja) tetap 409, tidak ada baris baru
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow()],
    automation_queue: [queueRow({ id: 'q-hidup', status: 'processing', processed_at: '2026-11-23T09:50:00.000Z' })],  // Job processing baru 10 menit
  })
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 409)  // 409
  assert.deepEqual(res.body, { error: 'Agent is already working on this application' })  // Isi galat persis
  assert.equal(db.rows('automation_queue').length, 1)  // Tidak ada baris baru
  assert.equal(db.rows('automation_queue')[0].status, 'processing')  // Status tetap processing
})

test('rerun: extension_apply processing dengan heartbeat 10 menit lalu ditutup dan rerun masuk antrean ekstensi', async () => {  // Tes: extension_apply processing dengan heartbeat basi ditutup dan rerun masuk antrean ekstensi
  const db = new FakeDb({  // Data awal
    approval_requests: [approvalRow({ apply_channel: 'extension' })],  // Persetujuan berkanal extension
    automation_queue: [
      queueRow({ id: 'q-ext', job_type: 'extension_apply', status: 'processing', processed_at: '2026-11-23T09:40:00.000Z', heartbeat_at: '2026-11-23T09:50:00.000Z' }),
    ],
  })
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  const rows = db.rows('automation_queue')  // Baris antrean
  assert.equal(rows.find((r) => r.id === 'q-ext')?.status, 'failed')  // Job lama ditandai failed
  assert.equal(rows.find((r) => r.status === 'pending')?.job_type, 'extension_apply')  // Job baru berjenis extension_apply
})
