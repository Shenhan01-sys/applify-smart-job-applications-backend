// Tes unit untuk services/manual-submit-guard.ts: keputusan murni (decideMarkSent, decideResolve) dan fungsi yang menulis ke DB (markApprovalSent, reportNotSent, closeApproval, fetchMarkSentFacts).
// Konsep: pengguna kadang mengirim lamaran sendiri lalu menekan "Tandai terkirim". Penjaga memastikan tanda itu tidak dobel, tidak bentrok dengan agen yang sedang bekerja, dan tidak menghapus bukti kirim lama.
// Fungsi keputusan (decide*) dites sebagai fungsi murni: masukan fakta, keluaran vonis. Bagian DB memakai FakeDb (tabel di memori). Padanan Laravel: unit test service class dan feature test dengan RefreshDatabase.
// Jalankan: npx tsx --test tests/approval-mark-sent.test.ts
import { test } from 'node:test'  // node:test (padanan PHPUnit)
import assert from 'node:assert/strict'  // Pengecekan strict
import { FakeDb } from './helpers/fakeDb.ts'  // Database palsu di memori
import {
  FOLLOW_UP_DAYS,  // Jumlah hari tindak lanjut (4)
  MANUAL_SUBMIT_NOTE,  // Catatan untuk log manual tanpa konfirmasi agen
  USER_CONFIRMED_NOTE,  // Catatan untuk log yang dikonfirmasi pengguna
  closeApproval,  // Menutup persetujuan
  decideMarkSent,  // Keputusan untuk tandai terkirim (fungsi murni)
  decideResolve,  // Keputusan untuk belum terkirim atau tutup
  fetchMarkSentFacts,  // Mengumpulkan fakta dari DB
  markApprovalSent,  // Menandai persetujuan terkirim
  reportNotSent,  // Melaporkan belum terkirim
  type MarkSentFacts,  // Tipe fakta yang dinilai
} from '../services/manual-submit-guard.ts'  // Sumber impor: ../services/manual-submit-guard.ts
import { APPROVAL_TTL_MS, freshApprovalId } from '../services/approval-shared.ts'  // Masa berlaku persetujuan dan pembuat ID persetujuan baru

/**
 * POST /api/approvals/:id/mark-sent: the decision is a pure function (decideMarkSent), the flow around it
 * (markApprovalSent) runs here against a fake database. Nothing is sent and no network is used.
 */

const NOW = new Date('2026-11-23T10:00:00.000Z')  // Waktu acuan tetap
const FOUR_DAYS_LATER = '2026-11-27T10:00:00.000Z'  // Empat hari setelah acuan: jadwal tindak lanjut
const PAST = '2026-11-20T00:00:00.000Z'  // Tanggal yang sudah lewat

const facts = (over: Partial<MarkSentFacts> = {}, approval: Record<string, any> | null = {}): MarkSentFacts => ({  // Pembuat fakta uji; over menimpa hitungan, approval menimpa baris persetujuan
  approval: approval === null ? null : { status: 'approved', job_id: 'j1', ...approval },  // Persetujuan approved dengan job_id; null berarti tidak ada
  usedCount: 0,  // Jumlah log kirim
  manualCount: 0,  // Jumlah log manual
  claimCount: 0,  // Jumlah klaim
  activeCount: 0,  // Jumlah pekerjaan aktif
  ...over,
})

// ---- decideMarkSent: every branch -------------------------------------------------------------------

test('decideMarkSent: disetujui, belum dipakai, tanpa klaim, tanpa job aktif: ok', () => {  // Tes: disetujui, belum dipakai, tanpa klaim, tanpa job aktif, hasilnya ok
  assert.deepEqual(decideMarkSent(facts()), { ok: true })  // Vonis ok
})

test('decideMarkSent: persetujuan tidak ada: 404', () => {  // Tes: persetujuan tidak ada menghasilkan 404
  assert.deepEqual(decideMarkSent(facts({}, null)), {  // Vonis 404 not_found
    ok: false, status: 404, code: 'not_found', error: 'Approval request not found',
  })
})

test('decideMarkSent: status selain approved: 409 not_approved', () => {  // Tes: status selain approved menghasilkan 409 not_approved
  for (const status of ['pending', 'rejected', 'expired', undefined, null]) {  // Untuk tiap status yang tidak sah
    assert.deepEqual(decideMarkSent(facts({}, { status })), {  // Vonis 409
      ok: false, status: 409, code: 'not_approved', error: 'Approval is not approved',
    })
  }
})

test('decideMarkSent: tanpa job_id: 422 no_job', () => {  // Tes: tanpa job_id menghasilkan 422 no_job
  for (const job_id of [null, undefined, '']) {  // Untuk job_id kosong, undefined, dan string kosong
    const v = decideMarkSent(facts({}, { job_id }))  // Hitung vonis
    assert.equal(v.ok, false)  // Tidak ok
    assert.equal((v as any).status, 422)  // Status 422
    assert.equal((v as any).code, 'no_job')  // Kode no_job
  }
})

test('decideMarkSent: kedaluwarsa tidak dicek, karena pengguna mengirim sendiri', () => {  // Tes: kedaluwarsa tidak dicek, karena pengguna mengirim sendiri di luar sistem
  assert.deepEqual(decideMarkSent(facts({}, { expires_at: PAST })), { ok: true })  // Walau expires_at sudah lewat, tetap ok
})

test('decideMarkSent: log success atau submit_unverified dari agen: 409 already_sent', () => {  // Tes: sudah ada log success atau submit_unverified dari agen menghasilkan 409 already_sent
  assert.deepEqual(decideMarkSent(facts({ usedCount: 1 })), {  // Vonis 409 already_sent
    ok: false, status: 409, code: 'already_sent', error: 'Application was already sent for this approval',
  })
})

test('decideMarkSent: klaim kirim ada (agen mungkin sudah mengirim): 409 already_sent', () => {  // Tes: ada klaim kirim (agen mungkin sudah mengirim) menghasilkan 409 already_sent
  const v = decideMarkSent(facts({ claimCount: 1 }))  // Satu klaim
  assert.equal(v.ok, false)  // Tidak ok
  assert.equal((v as any).status, 409)  // Status 409
  assert.equal((v as any).code, 'already_sent')  // Kode already_sent
})

test('decideMarkSent: konfirmasi pengguna sebelumnya ditambah klaim agen: aman diulang (alreadyMarked)', () => {  // Tes: konfirmasi pengguna sebelumnya ditambah klaim agen aman diulang (alreadyMarked)
  // Sejak 26 November 2026 pengguna boleh mengonfirmasi kirim yang tidak pasti, jadi klaim dan log manual bisa berdampingan.
  assert.deepEqual(decideMarkSent(facts({ usedCount: 1, manualCount: 1, claimCount: 1 })), { ok: true, alreadyMarked: true })
})

test('decideMarkSent: kirim belum terkonfirmasi (submit_unverified) boleh dikonfirmasi pengguna', () => {  // Tes: kirim belum terkonfirmasi (submit_unverified) boleh dikonfirmasi pengguna
  assert.deepEqual(decideMarkSent(facts({ usedCount: 1, unverifiedCount: 1 })), { ok: true })  // Satu log unverified: ok
  assert.deepEqual(decideMarkSent(facts({ usedCount: 1, unverifiedCount: 1, claimCount: 1, claimInProgress: false })), { ok: true })  // Ditambah klaim yang macet: tetap ok
})

test('decideMarkSent: unverified dicampur success agen tetap already_sent', () => {  // Tes: unverified dicampur success agen tetap already_sent
  const v = decideMarkSent(facts({ usedCount: 2, unverifiedCount: 1 }))  // Dua log, satu unverified
  assert.equal((v as any).code, 'already_sent')  // Kode already_sent
})

test('decideMarkSent: klaim macet tanpa log (worker berhenti atau ekstensi basi) boleh dikonfirmasi', () => {  // Tes: klaim macet tanpa log (worker berhenti atau ekstensi basi) boleh dikonfirmasi
  assert.deepEqual(decideMarkSent(facts({ claimCount: 1, claimInProgress: false })), { ok: true })  // Klaim tidak sedang berjalan: ok
})

test('decideMarkSent: klaim ekstensi yang masih baru berarti ekstensi mungkin sedang mengirim: 409 agent_working', () => {  // Tes: klaim ekstensi yang masih baru berarti ekstensi mungkin sedang mengirim, 409 agent_working
  const v = decideMarkSent(facts({ claimCount: 1, claimInProgress: true }))  // Klaim sedang berjalan
  assert.equal((v as any).status, 409)  // Status 409
  assert.equal((v as any).code, 'agent_working')  // Kode agent_working
})

test('decideMarkSent: persetujuan sudah diganti persetujuan baru: 409 already_resolved; ditutup tetap boleh dikonfirmasi', () => {  // Tes: persetujuan sudah diganti persetujuan baru ditolak; yang ditutup tetap boleh
  assert.equal((decideMarkSent(facts({ replacedCount: 1 })) as any).code, 'already_resolved')  // Diganti: already_resolved
  assert.deepEqual(decideMarkSent(facts({ closedCount: 1 })), { ok: true })  // Ditutup: ok
})

// ---- decideResolve: Belum terkirim, ulangi dan Tutup ---------------------------------------------------

test('decideResolve: disetujui dan tidak ada yang berjalan: ok untuk not_sent dan close', () => {  // Tes: decideResolve ok untuk not_sent dan close bila disetujui dan tidak ada yang berjalan
  assert.deepEqual(decideResolve(facts(), 'not_sent'), { ok: true })  // not_sent ok
  assert.deepEqual(decideResolve(facts(), 'close'), { ok: true })  // close ok
  assert.deepEqual(decideResolve(facts({ usedCount: 1, unverifiedCount: 1 }), 'not_sent'), { ok: true })  // Log unverified tidak menghalangi not_sent
  assert.deepEqual(decideResolve(facts({ claimCount: 1, claimInProgress: false }), 'close'), { ok: true })  // Klaim macet tidak menghalangi close
})

test('decideResolve: tidak ada, bukan disetujui, atau tanpa job (hanya not_sent): 404, 409, 422', () => {  // Tes: 404 bila tidak ada, 409 bila bukan approved, 422 bila tanpa job (hanya untuk not_sent)
  assert.equal((decideResolve(facts({}, null), 'close') as any).status, 404)  // Tidak ada: 404
  assert.equal((decideResolve(facts({}, { status: 'pending' }), 'close') as any).code, 'not_approved')  // Bukan approved: not_approved
  assert.equal((decideResolve(facts({}, { job_id: null }), 'not_sent') as any).code, 'no_job')  // Tanpa job untuk not_sent: no_job
  assert.deepEqual(decideResolve(facts({}, { job_id: null }), 'close'), { ok: true }, 'Tutup tidak butuh lowongan')  // Tanpa job untuk close tetap ok
})

test('decideResolve: sudah terkirim (agen atau konfirmasi pengguna): 409 already_sent', () => {  // Tes: sudah terkirim menghasilkan already_sent untuk kedua jenis
  for (const kind of ['not_sent', 'close'] as const) {  // Untuk not_sent dan close
    assert.equal((decideResolve(facts({ usedCount: 1 }), kind) as any).code, 'already_sent')  // Log kirim ada
    assert.equal((decideResolve(facts({ usedCount: 1, manualCount: 1 }), kind) as any).code, 'already_sent')  // Log manual juga dihitung
  }
})

test('decideResolve: agen atau ekstensi masih bekerja: 409 agent_working', () => {  // Tes: agen atau ekstensi masih bekerja menghasilkan agent_working
  for (const kind of ['not_sent', 'close'] as const) {  // Untuk kedua jenis
    assert.equal((decideResolve(facts({ activeCount: 1 }), kind) as any).code, 'agent_working')  // Pekerjaan aktif
    assert.equal((decideResolve(facts({ claimCount: 1, claimInProgress: true }), kind) as any).code, 'agent_working')  // Klaim sedang berjalan
  }
})

test('decideResolve: sudah diganti atau ditutup: 409 already_resolved', () => {  // Tes: sudah diganti atau ditutup menghasilkan already_resolved
  for (const kind of ['not_sent', 'close'] as const) {  // Untuk kedua jenis
    assert.equal((decideResolve(facts({ replacedCount: 1 }), kind) as any).code, 'already_resolved')  // Sudah diganti
    assert.equal((decideResolve(facts({ closedCount: 1 }), kind) as any).code, 'already_resolved')  // Sudah ditutup
  }
})

test('decideMarkSent: log manual dicampur log agen: already_sent', () => {  // Tes: log manual dicampur log agen tetap already_sent
  const v = decideMarkSent(facts({ usedCount: 2, manualCount: 1 }))  // Dua log kirim, satu manual
  assert.equal((v as any).code, 'already_sent')  // Kode already_sent
})

test('decideMarkSent: hanya penandaan manual sebelumnya: ok dan alreadyMarked (aman diulang)', () => {  // Tes: hanya penandaan manual sebelumnya, ok dan alreadyMarked (aman diulang)
  assert.deepEqual(decideMarkSent(facts({ usedCount: 1, manualCount: 1 })), { ok: true, alreadyMarked: true })  // Satu log manual
  assert.deepEqual(decideMarkSent(facts({ usedCount: 2, manualCount: 2 })), { ok: true, alreadyMarked: true })  // Dua log manual
})

test('decideMarkSent: agen sedang bekerja pada persetujuan ini: 409 agent_working', () => {  // Tes: agen sedang bekerja pada persetujuan ini menghasilkan 409 agent_working
  assert.deepEqual(decideMarkSent(facts({ activeCount: 1 })), {  // Vonis 409 agent_working
    ok: false, status: 409, code: 'agent_working', error: 'Agent is already working on this application',
  })
})

test('decideMarkSent: urutan aturan. Terkirim mengalahkan aktif; status dan job_id mengalahkan semuanya', () => {  // Tes: urutan aturan. Terkirim mengalahkan aktif; status dan job_id mengalahkan semuanya
  const all = { usedCount: 1, claimCount: 1, activeCount: 1 }  // Semua kondisi menyala sekaligus
  assert.equal((decideMarkSent(facts(all)) as any).code, 'already_sent')  // Terkirim menang
  assert.equal((decideMarkSent(facts({ activeCount: 1 })) as any).code, 'agent_working')  // Hanya aktif: agent_working
  assert.equal((decideMarkSent(facts(all, { status: 'pending' })) as any).code, 'not_approved')  // Status pending mengalahkan yang lain
  assert.equal((decideMarkSent(facts(all, { job_id: null })) as any).code, 'no_job')  // Tanpa job_id mengalahkan yang lain
})

// ---- fetchMarkSentFacts + markApprovalSent against a fake database ----------------------------------------

const approvalRow = (over: Record<string, any> = {}) => ({  // Pembuat baris persetujuan uji (fixture)
  id: 'a1', user_id: 'u1', job_id: 'j1', application_id: 'app1', job_title: 'Judul Persetujuan', company: 'PT Persetujuan',
  platform: 'web', status: 'approved', expires_at: PAST, ...over,  // Status approved, sudah kedaluwarsa
})
const jobRow = (over: Record<string, any> = {}) => ({  // Pembuat baris lowongan uji
  id: 'j1', title: 'Backend Engineer', company: 'PT Contoh', platform_source: 'jobstreet', ...over,
})
const appRow = (over: Record<string, any> = {}) => ({  // Pembuat baris aplikasi uji
  id: 'app1', user_id: 'u1', job_id: 'j1', status: 'ready', submitted_at: null, follow_up_scheduled: null,
  follow_up_sent: false, ...over,
})
const queueRow = (over: Record<string, any> = {}) => ({  // Pembuat baris antrean uji
  id: `q-${Math.random()}`, user_id: 'u1', job_type: 'apply', status: 'completed',
  payload: { approval_request_id: 'a1', job_id: 'j1', approved: true }, ...over,  // Payload menunjuk persetujuan a1
})
const logRow = (over: Record<string, any> = {}) => ({  // Pembuat baris log uji
  id: `l-${Math.random()}`, user_id: 'u1', action: 'apply', status: 'ready', details: { approval_request_id: 'a1' }, ...over,
})
const claimRow = (over: Record<string, any> = {}) => ({  // Pembuat baris klaim uji
  approval_request_id: 'a1', user_id: 'u1', channel: 'worker', queue_job_id: null, run_id: 'r1', ...over,
})

const seed = (extra: Record<string, any[]> = {}) =>  // Database palsu berisi persetujuan, lowongan, dan aplikasi
  new FakeDb({  // Buat FakeDb
    approval_requests: [approvalRow()],  // Satu persetujuan
    jobs: [jobRow()],  // Satu lowongan
    ai_applications: [appRow()],  // Satu aplikasi
    ...extra,  // Tabel tambahan dari tes
  })

const run = (db: FakeDb, userId = 'u1', id = 'a1', announce?: (id: string) => Promise<unknown>) =>  // Jalankan markApprovalSent dengan waktu tetap
  markApprovalSent(db, userId, id, NOW, announce)  // Panggil fungsi yang dites

test('tandai terkirim sah: log success manual dan kartu pindah ke submitted, 200 { success: true }', async () => {  // Tes: tandai terkirim sah menulis log success manual dan memindahkan kartu ke submitted, 200
  const db = seed({  // Data awal
    automation_queue: [queueRow()],  // Satu job antrean yang sudah selesai
    application_logs: [  // Log lama: agen berhenti sebelum tombol kirim
      logRow({ status: 'ready', details: { approval_request_id: 'a1', submit_blocked: 'not_allowed', filled_fields: [] } }),
    ],
  })
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // Status 200
  assert.deepEqual(res.body, { success: true })  // Isi respons success true

  const logs = db.rows('application_logs')  // Ambil log
  assert.equal(logs.length, 2)  // Sekarang dua log
  const written = logs[1]  // Log baru ada di urutan kedua
  assert.equal(written.user_id, 'u1')  // Milik pengguna
  assert.equal(written.action, 'apply')  // Aksi apply
  assert.equal(written.status, 'success')  // Status success
  assert.equal(written.job_id, 'j1')  // Lowongan sama
  assert.equal(written.job_title, 'Backend Engineer')  // Judul dari lowongan
  assert.equal(written.company, 'PT Contoh')  // Perusahaan dari lowongan
  assert.equal(written.platform, 'jobstreet')  // Platform dari lowongan
  assert.deepEqual(written.details, {  // Rincian log persis seperti ini
    approval_request_id: 'a1',
    manual: true,
    reason: 'manual_submit',
    note: MANUAL_SUBMIT_NOTE,
    confirmed_by: 'user',
    confirmed_from: 'no_agent_confirmation',
  })

  const app = db.rows('ai_applications')[0]  // Kartu lamaran
  assert.equal(app.status, 'submitted')  // Pindah ke submitted
  assert.equal(app.submitted_at, NOW.toISOString())  // Waktu kirim diisi
  assert.equal(app.follow_up_scheduled, FOUR_DAYS_LATER)  // Tindak lanjut dijadwalkan empat hari kemudian
  assert.equal(app.follow_up_sent, false)  // Belum ada tindak lanjut terkirim
  assert.equal(app.updated_at, NOW.toISOString())  // Waktu ubah terisi
  assert.equal(FOLLOW_UP_DAYS, 4)  // Konstanta empat hari

  assert.equal(db.rows('approval_submit_claims').length, 0, 'tidak ada klaim: kolom channel hanya worker atau extension')  // Tidak ada klaim baru yang ditulis
  assert.equal(db.rows('automation_queue').length, 1, 'tidak ada tugas antrean baru')  // Tidak ada tugas antrean baru
  assert.equal(db.rows('approval_requests')[0].status, 'approved', 'baris persetujuan tidak diubah')  // Baris persetujuan tidak diubah
})

test('tandai terkirim: kedaluwarsa tidak menghalangi', async () => {  // Tes: kedaluwarsa tidak menghalangi tanda terkirim
  const db = seed({ approval_requests: [approvalRow({ expires_at: PAST })] })  // Persetujuan kedaluwarsa
  assert.equal((await run(db)).status, 200)  // Tetap 200
  assert.equal(db.rows('application_logs').length, 1)  // Satu log ditulis
})

test('tandai terkirim: log memakai ringkasan persetujuan bila lowongan tidak terbaca, platform bawaan web', async () => {  // Tes: log memakai ringkasan persetujuan bila lowongan tidak terbaca; platform bawaan web
  const db = new FakeDb({  // Tanpa tabel jobs
    approval_requests: [approvalRow({ platform: null })],  // Platform kosong
    ai_applications: [appRow()],
  })
  assert.equal((await run(db)).status, 200)  // Tetap 200
  const written = db.rows('application_logs')[0]  // Log yang ditulis
  assert.equal(written.job_title, 'Judul Persetujuan')  // Judul dari persetujuan
  assert.equal(written.company, 'PT Persetujuan')  // Perusahaan dari persetujuan
  assert.equal(written.platform, 'web')  // Platform bawaan web
})

test('tandai terkirim: follow_up_scheduled yang sudah ada dipertahankan', async () => {  // Tes: jadwal tindak lanjut yang sudah ada dipertahankan
  const existing = '2026-12-01T00:00:00.000Z'  // Jadwal lama
  const db = seed({ ai_applications: [appRow({ follow_up_scheduled: existing })] })  // Kartu dengan jadwal lama
  assert.equal((await run(db)).status, 200)  // Tetap 200
  assert.equal(db.rows('ai_applications')[0].follow_up_scheduled, existing)  // Jadwal tidak tertimpa
})

test('tandai terkirim: kartu hanya maju. submitted, follow_up, responded, closed tidak diubah', async () => {  // Tes: kartu hanya maju; status lanjut tidak mundur ke submitted
  for (const status of ['submitted', 'follow_up', 'responded', 'closed']) {  // Untuk tiap status lanjut
    const db = seed({ ai_applications: [appRow({ status, submitted_at: '2026-11-22T00:00:00.000Z' })] })  // Kartu dengan status itu
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 200, status)  // 200
    const app = db.rows('ai_applications')[0]  // Kartu
    assert.equal(app.status, status)  // Status tidak berubah
    assert.equal(app.submitted_at, '2026-11-22T00:00:00.000Z')  // Waktu kirim lama utuh
    assert.equal(db.rows('application_logs').length, 1, 'log tetap ditulis supaya persetujuan terpakai')  // Log tetap ditulis supaya persetujuan terpakai
  }
})

test('tandai terkirim: draf juga pindah ke submitted', async () => {  // Tes: draf juga pindah ke submitted
  const db = seed({ ai_applications: [appRow({ status: 'draft' })] })  // Kartu draf
  assert.equal((await run(db)).status, 200)  // 200
  assert.equal(db.rows('ai_applications')[0].status, 'submitted')  // Menjadi submitted
})

test('tandai terkirim: kartu milik pengguna lain tidak disentuh', async () => {  // Tes: kartu milik pengguna lain tidak disentuh (filter user_id)
  const db = seed({ ai_applications: [appRow({ user_id: 'u2' })] })  // Kartu milik u2
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  assert.equal(db.rows('ai_applications')[0].status, 'ready')  // Kartu tetap ready
  assert.equal(db.rows('application_logs').length, 1)  // Log tetap ditulis
})

test('tandai terkirim: tanpa application_id, kartu terbaru untuk lowongan itu yang dipindah', async () => {  // Tes: tanpa application_id, kartu terbaru untuk lowongan itu yang dipindah
  const db = seed({  // Data awal
    approval_requests: [approvalRow({ application_id: null })],  // Persetujuan tanpa application_id
    ai_applications: [
      appRow({ id: 'lama', created_at: '2026-11-20T00:00:00.000Z' }),  // Kartu lama
      appRow({ id: 'baru', created_at: '2026-11-22T00:00:00.000Z' }),  // Kartu baru
      appRow({ id: 'lain', job_id: 'j9', created_at: '2026-11-23T00:00:00.000Z' }),  // Kartu lowongan lain
    ],
  })
  assert.equal((await run(db)).status, 200)  // 200
  const byId = Object.fromEntries(db.rows('ai_applications').map((r) => [r.id, r.status]))  // Peta id ke status
  assert.deepEqual(byId, { lama: 'ready', baru: 'submitted', lain: 'ready' })  // Hanya kartu baru yang submitted
})

test('tandai terkirim: tanpa kartu lamaran sama sekali tetap 200 dan log ditulis', async () => {  // Tes: tanpa kartu lamaran sama sekali tetap 200 dan log ditulis
  const db = seed({ ai_applications: [] })  // Tanpa kartu
  assert.equal((await run(db)).status, 200)  // 200
  assert.equal(db.rows('application_logs').length, 1)  // Log tetap ditulis
})

test('tandai terkirim: persetujuan tidak ada atau milik pengguna lain: 404, tidak ada tulisan', async () => {  // Tes: persetujuan tidak ada atau milik pengguna lain menghasilkan 404 tanpa tulisan
  const db = seed({ approval_requests: [approvalRow({ user_id: 'u2' })] })  // Milik u2
  assert.equal((await run(db)).status, 404)  // Pengguna u1 dapat 404
  assert.equal((await run(db, 'u1', 'tidak-ada')).status, 404)  // ID tidak ada juga 404
  assert.equal(db.writes.length, 0)  // Tidak ada tulisan ke DB
})

test('tandai terkirim: status pending, rejected, atau expired: 409 not_approved', async () => {  // Tes: status pending, rejected, atau expired menghasilkan 409 not_approved
  for (const status of ['pending', 'rejected', 'expired']) {  // Untuk tiap status
    const db = seed({ approval_requests: [approvalRow({ status })] })  // Data awal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 409, status)  // 409
    assert.equal((res.body as any).code, 'not_approved')  // Kode not_approved
    assert.equal(db.writes.length, 0)  // Tidak ada tulisan
  }
})

test('tandai terkirim: tanpa job_id: 422 dan tidak ada tulisan', async () => {  // Tes: tanpa job_id menghasilkan 422 dan tidak ada tulisan
  const db = seed({ approval_requests: [approvalRow({ job_id: null })] })  // Persetujuan tanpa job_id
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 422)  // 422
  assert.equal((res.body as any).code, 'no_job')  // Kode no_job
  assert.equal(db.writes.length, 0)  // Tidak ada tulisan
})

test('tandai terkirim: log success dari agen: 409 already_sent, kartu tidak berubah', async () => {  // Tes: log success dari agen menghasilkan 409 already_sent, kartu tidak berubah
  const db = seed({ application_logs: [logRow({ status: 'success' })] })  // Log success sudah ada
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 409)  // 409
  assert.deepEqual(res.body, { error: 'Application was already sent for this approval', code: 'already_sent' })  // Isi respons persis
  assert.equal(db.rows('application_logs').length, 1)  // Log tidak bertambah
  assert.equal(db.rows('ai_applications')[0].status, 'ready')  // Kartu tetap ready
  assert.equal(db.writes.length, 0)  // Tidak ada tulisan
})

test('tandai terkirim: kirim belum terkonfirmasi (submit_unverified) dikonfirmasi pengguna, ditandai bukan konfirmasi sistem', async () => {  // Tes: kirim belum terkonfirmasi dikonfirmasi pengguna, ditandai bukan agen; ulangan aman
  // Kasus nyata Hans 23 November 2026: log ready + submit_unverified, tanpa baris klaim.
  const db = seed({
    approval_requests: [approvalRow({ expires_at: PAST })],
    application_logs: [logRow({ status: 'ready' }), logRow({ status: 'submit_unverified', details: { approval_request_id: 'a1', submit_check: { verdict: 'uncertain' } } })],
  })
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  const written = db.rows('application_logs')[2]  // Log baru di urutan ketiga
  assert.equal(written.status, 'success')  // Status success
  assert.equal(written.details.manual, true)  // Ditandai manual
  assert.equal(written.details.confirmed_by, 'user')  // Dikonfirmasi pengguna
  assert.equal(written.details.confirmed_from, 'submit_unverified')  // Asal konfirmasi submit_unverified
  assert.equal(written.details.note, USER_CONFIRMED_NOTE)  // Catatan konfirmasi pengguna
  assert.equal(db.rows('ai_applications')[0].status, 'submitted')  // Kartu submitted
  // Ulang: idempoten, tidak ada log ketiga.
  const again = await run(db)
  assert.deepEqual(again.body, { success: true, already_marked: true })  // Ulangan memberi already_marked
  assert.equal(db.rows('application_logs').length, 3)  // Log tidak bertambah
})

test('tandai terkirim: klaim worker macet (tidak ada tugas aktif, tidak ada log) boleh dikonfirmasi', async () => {  // Tes: klaim worker macet (tidak ada tugas aktif, tidak ada log) boleh dikonfirmasi
  const db = seed({ approval_submit_claims: [claimRow()] })  // Satu klaim
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  assert.equal(db.rows('application_logs')[0].details.confirmed_from, 'claim_unconfirmed')  // Asal konfirmasi claim_unconfirmed
  assert.equal(db.rows('approval_submit_claims').length, 1, 'klaim lama tidak dihapus')  // Klaim lama tidak dihapus
})

test('tandai terkirim: klaim ekstensi yang masih baru ditolak 409 agent_working, klaim basi boleh', async () => {  // Tes: klaim ekstensi yang masih baru ditolak 409 agent_working; klaim basi boleh
  const fresh = seed({ approval_submit_claims: [claimRow({ channel: 'extension', created_at: new Date(NOW.getTime() - 30_000).toISOString() })] })  // Panggil seed
  const refused = await run(fresh)  // Jalankan
  assert.equal(refused.status, 409)  // 409
  assert.equal((refused.body as any).code, 'agent_working')  // Kode agent_working
  assert.equal(fresh.writes.length, 0)  // Tidak ada tulisan

  const stale = seed({ approval_submit_claims: [claimRow({ channel: 'extension', created_at: new Date(NOW.getTime() - 3 * 60_000).toISOString() })] })  // Panggil seed
  assert.equal((await run(stale)).status, 200)  // Klaim basi: 200
})

test('tandai terkirim (UAT-010): klaim ekstensi baru tetapi ekstensi sudah lapor submit_unverified sesudahnya -> boleh dikonfirmasi', async () => {  // Tes: klaim ekstensi baru tetapi ekstensi sudah lapor submit_unverified sesudahnya boleh dikonfirmasi
  const claimedAt = new Date(NOW.getTime() - 60_000).toISOString()  // Waktu klaim
  const reportedAt = new Date(NOW.getTime() - 50_000).toISOString()  // Waktu laporan ekstensi, lebih baru dari klaim
  const db = seed({  // Siapkan database palsu di memori
    approval_submit_claims: [claimRow({ channel: 'extension', created_at: claimedAt })],
    application_logs: [logRow({ status: 'submit_unverified', created_at: reportedAt, details: { approval_request_id: 'a1' } })],
  })
  assert.equal((await run(db)).status, 200)  // 200

  // Laporan lama (sebelum klaim ini) tidak membebaskan klaim yang masih berjalan.
  const olderReport = new Date(NOW.getTime() - 10 * 60_000).toISOString()
  const busy = seed({  // Panggil seed
    approval_submit_claims: [claimRow({ channel: 'extension', created_at: claimedAt })],
    application_logs: [logRow({ status: 'submit_unverified', created_at: olderReport, details: { approval_request_id: 'a1' } })],
  })
  const refused = await run(busy)  // Laporan lebih lama dari klaim: tetap ditolak
  assert.equal(refused.status, 409)  // 409
  assert.equal((refused.body as any).code, 'agent_working')  // Kode agent_working
})

test('tandai terkirim: persetujuan yang sudah diganti persetujuan baru ditolak 409 already_resolved', async () => {  // Tes: persetujuan yang sudah diganti persetujuan baru ditolak 409 already_resolved
  const db = seed({ application_logs: [logRow({ status: 'incomplete', details: { approval_request_id: 'a1', reason: 'user_not_sent' } })] })  // Log incomplete penanda diganti
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 409)  // 409
  assert.equal((res.body as any).code, 'already_resolved')  // Kode already_resolved
  assert.equal(db.writes.length, 0)  // Tidak ada tulisan
})

test('tandai terkirim: klaim persetujuan lain atau pengguna lain tidak menghalangi', async () => {  // Tes: klaim persetujuan lain atau pengguna lain tidak menghalangi
  const db = seed({  // Data awal
    approval_submit_claims: [claimRow({ approval_request_id: 'a-lain' }), claimRow({ approval_request_id: 'a1', user_id: 'u2' })],
  })
  assert.equal((await run(db)).status, 200)  // 200
})

test('tandai terkirim: log lain tidak menghalangi (ready, incomplete, failed, persetujuan lain, pengguna lain)', async () => {  // Tes: log lain (ready, incomplete, failed, persetujuan lain, pengguna lain) tidak menghalangi
  const db = seed({  // Data awal
    application_logs: [
      logRow({ status: 'ready' }),
      logRow({ status: 'incomplete' }),
      logRow({ status: 'failed' }),
      logRow({ status: 'success', details: { approval_request_id: 'a-lain' } }),
      logRow({ status: 'success', user_id: 'u2' }),
    ],
  })
  assert.equal((await run(db)).status, 200)  // 200
})

test('tandai terkirim: job apply pending atau processing: 409 agent_working', async () => {  // Tes: job apply pending atau processing menghasilkan 409 agent_working
  for (const status of ['pending', 'processing']) {  // Untuk tiap status aktif
    const db = seed({ automation_queue: [queueRow({ status })] })  // Satu job aktif
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 409, status)  // 409
    assert.deepEqual(res.body, { error: 'Agent is already working on this application', code: 'agent_working' })  // Isi respons persis
    assert.equal(db.writes.length, 0)  // Tidak ada tulisan
  }
})

test('tandai terkirim: job aktif milik persetujuan lain, pengguna lain, atau jenis lain tidak menghalangi', async () => {  // Tes: job aktif milik persetujuan lain, pengguna lain, atau jenis lain tidak menghalangi
  const db = seed({  // Data awal
    automation_queue: [
      queueRow({ status: 'pending', payload: { approval_request_id: 'a-lain' } }),
      queueRow({ status: 'processing', user_id: 'u2' }),
      queueRow({ status: 'pending', job_type: 'email_apply' }),
      queueRow({ status: 'pending', payload: { job_id: 'j9' } }),
      queueRow({ status: 'failed' }),
    ],
  })
  assert.equal((await run(db)).status, 200)  // 200
})

test('tandai terkirim dua kali: yang kedua 200 already_marked tanpa log kedua', async () => {  // Tes: tandai dua kali; yang kedua 200 already_marked tanpa log kedua (idempoten)
  const db = seed()  // Data awal
  assert.deepEqual((await run(db)).body, { success: true })  // Pertama: success
  const second = await run(db)  // Kedua
  assert.equal(second.status, 200)  // 200
  assert.deepEqual(second.body, { success: true, already_marked: true })  // Respons already_marked
  assert.equal(db.rows('application_logs').length, 1)  // Log tetap satu
})

test('ulangi setelah kartu gagal diubah: log sudah ada, kartu dipindah pada percobaan kedua', async () => {  // Tes: bila ubah kartu gagal lalu diulang, log sudah ada dan kartu dipindah pada percobaan kedua
  const db = seed()  // Data awal
  db.failOn('ai_applications', 'update', 'db mati')  // Paksa update kartu gagal
  const first = await run(db)  // Percobaan pertama
  assert.equal(first.status, 500)  // 500
  assert.equal(db.rows('application_logs').length, 1, 'log tertulis lebih dulu')  // Log sudah tertulis lebih dulu
  assert.equal(db.rows('ai_applications')[0].status, 'ready')  // Kartu belum berubah

  const healthy = new FakeDb({ ...db.tables })  // Database sehat dengan tabel yang sama
  const second = await run(healthy)  // Percobaan kedua
  assert.equal(second.status, 200)  // 200
  assert.deepEqual(second.body, { success: true, already_marked: true })  // already_marked
  assert.equal(healthy.rows('application_logs').length, 1)  // Log tetap satu
  assert.equal(healthy.rows('ai_applications')[0].status, 'submitted')  // Kartu kini submitted
})

test('tandai terkirim: pengumuman status dipanggil sekali dengan id kartu yang berubah', async () => {  // Tes: pengumuman status dipanggil sekali dengan id kartu yang berubah
  const seen: string[] = []  // Daftar id yang diumumkan
  const db = seed()  // Data awal
  assert.equal((await run(db, 'u1', 'a1', async (id) => void seen.push(id))).status, 200)  // Jalankan dengan pengumuman palsu
  assert.deepEqual(seen, ['app1'])  // Hanya app1
})

test('tandai terkirim: pengumuman tidak dipanggil bila kartu tidak berubah', async () => {  // Tes: pengumuman tidak dipanggil bila kartu tidak berubah
  const seen: string[] = []  // Daftar id
  const db = seed({ ai_applications: [appRow({ status: 'submitted' })] })  // Kartu sudah submitted
  assert.equal((await run(db, 'u1', 'a1', async (id) => void seen.push(id))).status, 200)  // Jalankan
  assert.deepEqual(seen, [])  // Tidak ada pengumuman
})

test('tandai terkirim: pengumuman yang gagal tidak mengubah jawaban', async () => {  // Tes: pengumuman yang gagal tidak mengubah jawaban
  const db = seed()  // Data awal
  const res = await run(db, 'u1', 'a1', async () => {  // Pengumuman yang melempar galat (misal Telegram mati)
    throw new Error('telegram mati')
  })
  assert.equal(res.status, 200)  // Tetap 200
  assert.deepEqual(res.body, { success: true })  // Isi respons success
})

test('tandai terkirim: kesalahan database dijawab 500 generik tanpa teks galat, tidak ada log bila pembacaan gagal', async () => {  // Tes: kesalahan database dijawab 500 generik tanpa teks galat, tidak ada log bila pembaca gagal
  for (const [table, op] of [  // Empat tabel yang dipaksa gagal bergantian
    ['approval_requests', 'select'],
    ['application_logs', 'select'],
    ['approval_submit_claims', 'select'],
    ['automation_queue', 'select'],
  ] as const) {
    const db = seed()  // Data awal
    db.failOn(table, op, 'db mati')  // Paksa tabel gagal
    const res = await run(db)  // Jalankan
    assert.equal(res.status, 500, `${table}.${op}`)  // 500
    assert.doesNotMatch(JSON.stringify(res.body), /db mati/) // teks galat database tidak sampai ke klien
    assert.equal((res.body as any).code, 'mark_failed')  // Kode mark_failed
    assert.equal(db.writes.length, 0, `${table}.${op}`)  // Tidak ada tulisan
  }
})

test('tandai terkirim: log gagal ditulis: 500 dan kartu tidak berubah', async () => {  // Tes: log gagal ditulis menghasilkan 500 dan kartu tidak berubah
  const db = seed()  // Data awal
  db.failOn('application_logs', 'insert', 'log mati')  // Paksa insert log gagal
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 500)  // 500
  assert.doesNotMatch(JSON.stringify(res.body), /log mati/)  // Pesan galat internal tidak bocor
  assert.equal((res.body as any).code, 'mark_failed')  // Kode mark_failed
  assert.equal(db.rows('ai_applications')[0].status, 'ready')  // Kartu tetap ready
})

test('tandai terkirim: pembacaan lowongan gagal: 500, tidak ada log', async () => {  // Tes: pembacaan lowongan gagal menghasilkan 500, tidak ada log
  const db = seed()  // Data awal
  db.failOn('jobs', 'select', 'jobs mati')  // Paksa select jobs gagal
  const res = await run(db)  // Jalankan
  assert.equal(res.status, 500)  // 500
  assert.equal(db.rows('application_logs').length, 0)  // Tidak ada log
})

test('fetchMarkSentFacts: menghitung log, klaim, dan job aktif hanya milik persetujuan dan pengguna ini', async () => {  // Tes: fetchMarkSentFacts menghitung hanya milik persetujuan dan pengguna ini
  const db = seed({  // Data awal
    application_logs: [
      logRow({ status: 'success', details: { approval_request_id: 'a1', manual: true } }),
      logRow({ status: 'success', details: { approval_request_id: 'a1' } }),
      logRow({ status: 'success', details: { approval_request_id: 'a-lain' } }),
      logRow({ status: 'ready', details: { approval_request_id: 'a1' } }),
    ],
    approval_submit_claims: [claimRow(), claimRow({ approval_request_id: 'a-lain' })],
    automation_queue: [queueRow({ status: 'pending' }), queueRow({ status: 'completed' }), queueRow({ status: 'pending', user_id: 'u2' })],
  })
  const f = await fetchMarkSentFacts(db, 'u1', 'a1')  // Ambil fakta
  assert.equal(f.usedCount, 2)  // Dua log kirim
  assert.equal(f.manualCount, 1)  // Satu manual
  assert.equal(f.unverifiedCount, 0)  // Tidak ada unverified
  assert.equal(f.claimCount, 1)  // Satu klaim
  assert.equal(f.claimInProgress, false)  // Klaim tidak berjalan
  assert.equal(f.replacedCount, 0)  // Tidak ada yang diganti
  assert.equal(f.closedCount, 0)  // Tidak ada yang ditutup
  assert.equal(f.activeCount, 1)  // Satu job aktif
  assert.equal(f.approval?.job_id, 'j1')  // Persetujuan terbaca
  assert.equal((await fetchMarkSentFacts(db, 'u2', 'a1')).approval, null)  // Pengguna lain tidak melihat persetujuan ini
})

// ---- reportNotSent ("Belum terkirim, ulangi") ----------------------------------------------------------

const runNotSent = (db: FakeDb, userId = 'u1', id = 'a1') => reportNotSent(db, userId, id, NOW)  // Pembantu: jalankan reportNotSent dengan waktu tetap
const runClose = (db: FakeDb, userId = 'u1', id = 'a1') => closeApproval(db, userId, id, NOW)  // Pembantu: jalankan closeApproval dengan waktu tetap

const unverifiedSeed = (extra: Record<string, any[]> = {}) =>  // Data awal untuk skenario belum terkirim
  seed({  // Berbasis seed
    approval_requests: [approvalRow({ cover_letter: 'Surat lama', resume_url: 'u1/cv.pdf', answers: [{ question: 'Q', answer: 'A' }] })],  // Persetujuan berisi surat, CV, dan jawaban
    application_logs: [logRow({ status: 'submit_unverified' })],  // Log submit_unverified
    ...extra,
  })

test('belum terkirim: membuat persetujuan baru pending 24 jam, salinan surat, dan log user_not_sent', async () => {  // Tes: belum terkirim membuat persetujuan baru pending 24 jam, salinan surat, dan log user_not_sent
  const db = unverifiedSeed()  // Data awal
  const res = await runNotSent(db)  // Jalankan
  assert.equal(res.status, 200)  // 200
  const newId = freshApprovalId('a1')  // ID persetujuan baru deterministik
  assert.deepEqual(res.body, { success: true, new_approval_id: newId })  // Respons memuat ID baru

  const fresh = db.rows('approval_requests').find((r) => r.id === newId)  // Cari baris baru
  assert.ok(fresh)  // Ada
  assert.equal(fresh.user_id, 'u1')  // Milik pengguna
  assert.equal(fresh.status, 'pending')  // Status pending
  assert.equal(fresh.job_id, 'j1')  // Lowongan sama
  assert.equal(fresh.application_id, 'app1')  // Kartu sama
  assert.equal(fresh.cover_letter, 'Surat lama')  // Surat disalin
  assert.equal(fresh.resume_url, 'u1/cv.pdf')  // CV disalin
  assert.deepEqual(fresh.answers, [{ question: 'Q', answer: 'A' }])  // Cek: fresh.answers berisi sama persis dengan [{ question: 'Q', answer: 'A' }]
  assert.equal(fresh.expires_at, new Date(NOW.getTime() + APPROVAL_TTL_MS).toISOString())  // Cek: fresh.expires_at sama dengan new Date(NOW.getTime() + APPROVAL_TTL_MS).toISOString()
  assert.equal(APPROVAL_TTL_MS, 24 * 60 * 60 * 1000)  // Cek: APPROVAL_TTL_MS sama dengan 24 * 60 * 60 * 1000

  const log = db.rows('application_logs')[1]  // Panggil db.rows
  assert.equal(log.status, 'incomplete')  // Cek: log.status sama dengan 'incomplete'
  assert.equal(log.user_id, 'u1')  // Cek: log.user_id sama dengan 'u1'
  assert.deepEqual(log.details, {
    approval_request_id: 'a1',
    reason: 'user_not_sent',
    resolved_by: 'user',
    fresh_approval_id: newId,
    previous_outcome: 'submit_unverified',
  })
  assert.equal(db.rows('approval_requests').find((r) => r.id === 'a1')?.status, 'approved', 'persetujuan lama tidak diubah')  // Cek: db.rows('approval_requests').find((r) => r.id === 'a1')?.status sama dengan 'approved' (persetujuan lama tidak diubah)
  assert.equal(db.rows('ai_applications')[0].status, 'ready', 'kartu lamaran tidak diubah')  // Cek: db.rows('ai_applications')[0].status sama dengan 'ready' (kartu lamaran tidak diubah)
  assert.equal(db.rows('automation_queue').length, 0, 'tidak ada tugas antrean: agen baru jalan setelah persetujuan baru disetujui')  // Cek: db.rows('automation_queue').length sama dengan 0 (tidak ada tugas antrean: agen baru jalan setelah persetujuan baru disetujui)
})

// Tes: belum terkirim dua kali menghasilkan 409 already_resolved dan hanya satu persetujuan baru (idempoten)
test('belum terkirim: dua kali dijawab 409 already_resolved, hanya satu persetujuan baru', async () => {
  const db = unverifiedSeed()  // Panggil unverifiedSeed
  assert.equal((await runNotSent(db)).status, 200)  // Cek: (await runNotSent(db)).status sama dengan 200
  const second = await runNotSent(db)  // Panggil runNotSent
  assert.equal(second.status, 409)  // Cek: second.status sama dengan 409
  assert.equal((second.body as any).code, 'already_resolved')  // Cek: (second.body).code sama dengan 'already_resolved'
  assert.equal(db.rows('approval_requests').length, 2)  // Cek: db.rows('approval_requests').length sama dengan 2
})

// Tes: belum terkirim ditolak bila sudah terkirim, agen bekerja, bukan milik pengguna, atau bukan approved, tanpa tulisan apa pun
test('belum terkirim: ditolak bila sudah terkirim, agen bekerja, bukan milik pengguna, atau bukan approved', async () => {
  const sent = seed({ application_logs: [logRow({ status: 'success' })] })  // Panggil seed
  assert.equal((await runNotSent(sent)).status, 409)  // Cek: (await runNotSent(sent)).status sama dengan 409
  assert.equal(sent.writes.length, 0)  // Cek: sent.writes.length sama dengan 0

  const working = seed({ automation_queue: [queueRow({ status: 'processing' })] })  // Panggil seed
  assert.equal((await runNotSent(working)).status, 409)  // Cek: (await runNotSent(working)).status sama dengan 409
  assert.equal(working.writes.length, 0)  // Cek: working.writes.length sama dengan 0

  const others = seed({ approval_requests: [approvalRow({ user_id: 'u2' })] })  // Panggil seed
  assert.equal((await runNotSent(others)).status, 404)  // Cek: (await runNotSent(others)).status sama dengan 404
  assert.equal(others.writes.length, 0)  // Cek: others.writes.length sama dengan 0

  const pending = seed({ approval_requests: [approvalRow({ status: 'pending' })] })  // Panggil seed
  assert.equal((await runNotSent(pending)).status, 409)  // Cek: (await runNotSent(pending)).status sama dengan 409
  assert.equal(pending.writes.length, 0)  // Cek: pending.writes.length sama dengan 0
})

// Tes: persetujuan lain masih pending untuk lowongan itu (galat unik 23505 dari Postgres) menghasilkan 409 pending_exists. Insert dipalsukan agar selalu gagal duplikat.
test('belum terkirim: persetujuan lain yang masih pending untuk lowongan itu (23505, id turunan belum ada): 409 pending_exists', async () => {
  const db = unverifiedSeed()  // Panggil unverifiedSeed
  const realFrom = db.from.bind(db)  // Panggil db.from.bind
  ;(db as any).from = (table: string) => {  // Ganti db.from dengan versi palsu (mock)
    const q = realFrom(table)  // Panggil realFrom
    if (table !== 'approval_requests') return q
    const realInsert = q.insert.bind(q)  // Panggil q.insert.bind
    q.insert = (payload: any) => {
      const chain = realInsert(payload)  // Panggil realInsert
      chain.select = () => Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key' } })
      return chain
    }
    return q
  }
  const res = await runNotSent(db)  // Panggil runNotSent
  assert.equal(res.status, 409)  // Cek: res.status sama dengan 409
  assert.equal((res.body as any).code, 'pending_exists')  // Cek: (res.body).code sama dengan 'pending_exists'
  assert.equal(db.rows('application_logs').length, 1, 'log tidak ditulis')  // Cek: db.rows('application_logs').length sama dengan 1 (log tidak ditulis)
})

// Tes: log gagal ditulis lalu diulang; persetujuan baru yang sudah ada dipakai ulang dan log tetap ditulis sekali
test('belum terkirim: log gagal ditulis, ulangi: persetujuan baru yang sudah ada dipakai dan log ditulis', async () => {
  const db = unverifiedSeed()  // Panggil unverifiedSeed
  db.failOn('application_logs', 'insert', 'log mati')  // Paksa operasi insert pada tabel application_logs gagal (fault injection)
  const first = await runNotSent(db)  // Panggil runNotSent
  assert.equal(first.status, 500)  // Cek: first.status sama dengan 500
  assert.equal((first.body as any).code, 'not_sent_failed')  // Cek: (first.body).code sama dengan 'not_sent_failed'
  assert.doesNotMatch(JSON.stringify(first.body), /log mati/)  // Cek: JSON.stringify(first.body) tidak cocok dengan pola /log mati/
  assert.equal(db.rows('approval_requests').length, 2)  // Cek: db.rows('approval_requests').length sama dengan 2

  const healthy = new FakeDb({ ...db.tables })  // Buat objek FakeDb
  // Meniru kunci utama: penyisipan kedua dengan id yang sama bentrok.
  const realFrom = healthy.from.bind(healthy)
  ;(healthy as any).from = (table: string) => {  // Ganti healthy.from dengan versi palsu (mock)
    const q = realFrom(table)  // Panggil realFrom
    if (table !== 'approval_requests') return q
    const realInsert = q.insert.bind(q)  // Panggil q.insert.bind
    q.insert = (payload: any) => {
      const chain = realInsert(payload)  // Panggil realInsert
      chain.select = () => Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key' } })
      return chain
    }
    return q
  }
  const second = await runNotSent(healthy)  // Panggil runNotSent
  assert.equal(second.status, 200)  // Cek: second.status sama dengan 200
  assert.equal(healthy.rows('application_logs').filter((l) => l.details?.reason === 'user_not_sent').length, 1)
})

// Tes: galat database dijawab 500 generik not_sent_failed tanpa membocorkan pesan galat
test('belum terkirim: kesalahan database dijawab 500 generik', async () => {
  for (const [table, op] of [
    ['approval_requests', 'select'],
    ['application_logs', 'select'],
    ['approval_requests', 'insert'],
  ] as const) {
    const db = unverifiedSeed()  // Panggil unverifiedSeed
    db.failOn(table, op, 'db mati')
    const res = await runNotSent(db)  // Panggil runNotSent
    assert.equal(res.status, 500, `${table}.${op}`)  // Cek: res.status sama dengan 500
    assert.doesNotMatch(JSON.stringify(res.body), /db mati/)  // Cek: JSON.stringify(res.body) tidak cocok dengan pola /db mati/
    assert.equal((res.body as any).code, 'not_sent_failed')  // Cek: (res.body).code sama dengan 'not_sent_failed'
  }
})

// ---- closeApproval ("Tutup") ----------------------------------------------------------------------------

// Tes: tutup menulis satu log user_closed; kartu lamaran dan persetujuan tidak diubah
test('tutup: satu log user_closed, kartu lamaran dan persetujuan tidak diubah', async () => {
  const db = unverifiedSeed()  // Panggil unverifiedSeed
  const res = await runClose(db)  // Panggil runClose
  assert.equal(res.status, 200)  // Cek: res.status sama dengan 200
  assert.deepEqual(res.body, { success: true })  // Cek: res.body berisi sama persis dengan { success: true }
  const log = db.rows('application_logs')[1]  // Panggil db.rows
  assert.equal(log.status, 'incomplete')  // Cek: log.status sama dengan 'incomplete'
  assert.deepEqual(log.details, { approval_request_id: 'a1', reason: 'user_closed', resolved_by: 'user', previous_outcome: 'submit_unverified' })
  assert.equal(db.rows('approval_requests').length, 1)  // Cek: db.rows('approval_requests').length sama dengan 1
  assert.equal(db.rows('approval_requests')[0].status, 'approved')  // Cek: db.rows('approval_requests')[0].status sama dengan 'approved'
  assert.equal(db.rows('ai_applications')[0].status, 'ready')  // Cek: db.rows('ai_applications')[0].status sama dengan 'ready'
})

// Tes: tutup dua kali menghasilkan 409; yang sudah terkirim, agen bekerja, atau milik pengguna lain ditolak tanpa tulisan
test('tutup: dua kali 409 already_resolved; terkirim, agen bekerja, bukan milik pengguna ditolak tanpa tulisan', async () => {
  const db = unverifiedSeed()  // Panggil unverifiedSeed
  assert.equal((await runClose(db)).status, 200)  // Cek: (await runClose(db)).status sama dengan 200
  assert.equal((await runClose(db)).status, 409)  // Cek: (await runClose(db)).status sama dengan 409
  assert.equal(db.rows('application_logs').length, 2)  // Cek: db.rows('application_logs').length sama dengan 2

  const sent = seed({ application_logs: [logRow({ status: 'success' })] })  // Panggil seed
  assert.equal((await runClose(sent)).status, 409)  // Cek: (await runClose(sent)).status sama dengan 409
  const working = seed({ automation_queue: [queueRow({ status: 'pending' })] })  // Panggil seed
  assert.equal((await runClose(working)).status, 409)  // Cek: (await runClose(working)).status sama dengan 409
  const others = seed({ approval_requests: [approvalRow({ user_id: 'u2' })] })  // Panggil seed
  assert.equal((await runClose(others)).status, 404)  // Cek: (await runClose(others)).status sama dengan 404
  assert.equal(sent.writes.length + working.writes.length + others.writes.length, 0)  // Cek: sent.writes.length + working.writes.length + others.writes.length sama dengan 0
})

// Tes: kedaluwarsa tidak menghalangi tutup; log gagal ditulis dijawab 500 close_failed
test('tutup: kedaluwarsa tidak menghalangi, log gagal ditulis dijawab 500 generik', async () => {
  const ok = seed({ approval_requests: [approvalRow({ expires_at: PAST })] })  // Panggil seed
  assert.equal((await runClose(ok)).status, 200)  // Cek: (await runClose(ok)).status sama dengan 200

  const broken = seed()  // Panggil seed
  broken.failOn('application_logs', 'insert', 'log mati')  // Paksa operasi insert pada tabel application_logs gagal (fault injection)
  const res = await runClose(broken)  // Panggil runClose
  assert.equal(res.status, 500)  // Cek: res.status sama dengan 500
  assert.equal((res.body as any).code, 'close_failed')  // Cek: (res.body).code sama dengan 'close_failed'
  assert.doesNotMatch(JSON.stringify(res.body), /log mati/)  // Cek: JSON.stringify(res.body) tidak cocok dengan pola /log mati/
})
