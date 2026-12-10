// Tes integrasi: POST /api/jobs/applied-status (penanda "sudah dilamar" pada kartu lowongan) dengan data production yang disamarkan.
// Jenis: integrasi penuh via backendHarness (server sungguhan + Supabase tiruan strik). Fixture JSON (tests/fixtures) tidak diubah. Jalan: `npx tsx --test tests/integration/applied-status.test.ts`.
// Konsep: beforeEach = setUp tiap tes (padanan setUp PHPUnit); after = tearDown akhir. Fixture = data contoh tetap dari baris nyata.
import { test, beforeEach, after } from 'node:test'  // test, beforeEach, after dari node:test
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // readFileSync: membaca fixture JSON

/**
 * Integrasi UAT-023 / REQ-038: POST /api/jobs/applied-status pada server backend sungguhan (authMiddleware, rute, klien
 * supabase-js) terhadap Supabase tiruan strik. Data = baris production yang disamarkan (fixtures/uat023-applied-status.json).
 * Yang dibuktikan: butuh token, hanya data pengguna itu, kueri tidak ditolak skema, penanda sama dengan aturan penjaga
 * (409 already_applied pada Setujui), dan penjaga tetap menolak untuk lowongan yang sama.
 */
const h = await import('../helpers/backendHarness.ts')  // helper dari harness: api, database tiruan, user A/B, waktu depan
const { api, fake, USER_A, USER_B, future } = h

const fx = JSON.parse(readFileSync(new URL('../fixtures/uat023-applied-status.json', import.meta.url), 'utf8')) as {  // muat fixture: lowongan, lamaran, dan persetujuan yang disamarkan
  user_id: string
  other_user_id: string
  jobs: Array<Record<string, any>>
  ai_applications: Array<Record<string, any>>
  approval_requests: Array<Record<string, any>>
}
const J = (n: string) => `10000000-0000-4000-8000-${n.padStart(12, '0')}`  // J(n): id lowongan deterministik dari angka heksadesimal
/** Id fixture diganti id pengguna uji harness; selebihnya apa adanya. */
const swapUser = (id: unknown) => (id === fx.user_id ? USER_A.id : id === fx.other_user_id ? USER_B.id : id)  // swapUser: ganti id user fixture dengan id user uji harness

// seedAll: tanam semua baris fixture ke database tiruan (kolom visibility/created_by dibuang karena belum ada di skema yang dibaca).
function seedAll() {
  // `visibility` dan `created_by` belum ada di skema SQL non-DRAFT yang dibaca Supabase tiruan: kode produksi harus
  // jatuh ke kueri tanpa kolom itu (isMissingVisibilityColumnError), seperti sebelum migrasi privat dijalankan.
  for (const { _sintetis, visibility, created_by, ...job } of fx.jobs) fake.seed('jobs', job)  // tanam lowongan tanpa kolom khusus fixture
  for (const a of fx.ai_applications) fake.seed('ai_applications', { ...a, user_id: swapUser(a.user_id), cover_letter: 'Surat uji' })  // tanam lamaran dengan user diganti
  for (const r of fx.approval_requests) {  // tanam persetujuan pending
    fake.seed('approval_requests', {
      id: r.id, user_id: swapUser(r.user_id), job_id: r.job_id, application_id: r.application_id, job_title: 'Senior Product Owner',
      company: r.company, platform: 'lever', cover_letter: 'Surat uji', status: 'pending', expires_at: future(),
    })
  }
}

// Sebelum tiap tes: kosongkan database lalu tanam ulang fixture.
beforeEach(() => {
  fake.reset()  // reset data
  seedAll()  // tanam fixture
})
after(async () => {  // tutup server setelah semua tes selesai
  await fake.close()  // tutup Supabase tiruan
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()  // paksa proses selesai
})

const status = (ids: unknown, user: { token: string } | null = USER_A) =>  // status(): helper memanggil endpoint dengan daftar id dan user tertentu (default A)
  api('POST', '/api/jobs/applied-status', { user, body: { job_ids: ids } })  // kirim POST dengan job_ids

// Perilaku: tanpa token atau dengan token palsu -> 401.
// Dicegah: orang luar membaca riwayat lamaran user.
test('tanpa token atau token palsu: 401', async () => {
  assert.equal((await status([J('6')], null)).status, 401)  // tanpa token
  assert.equal((await status([J('6')], { token: 'token-palsu' })).status, 401)  // token palsu
})

// Perilaku: validasi masukan: bukan daftar = 400, lebih dari 300 id = 400, daftar kosong = 200 kosong.
// Dicegah: request raksasa yang membuat kueri database sangat besar.
test('masukan salah: job_ids bukan daftar = 400, lebih dari 300 = 400, daftar kosong = 200 kosong', async () => {
  const bad = await api('POST', '/api/jobs/applied-status', { body: { job_ids: 'x' } })  // job_ids bukan array
  assert.equal(bad.status, 400)  // harapan: 400
  assert.equal(bad.body.code, 'invalid_job_ids')  // harapan: kode invalid_job_ids
  const none = await api('POST', '/api/jobs/applied-status', { body: {} })  // tanpa job_ids
  assert.equal(none.status, 400)  // harapan: 400
  const many = await status(Array.from({ length: 301 }, (_, i) => J(i.toString(16))))  // 301 id
  assert.equal(many.status, 400)  // harapan: 400
  assert.equal(many.body.code, 'too_many_job_ids')  // harapan: kode too_many_job_ids
  const empty = await status([])  // daftar kosong
  assert.equal(empty.status, 200)  // harapan: 200
  assert.deepEqual(empty.body, { statuses: {} })  // harapan: statuses kosong
})

// Perilaku: satu panggilan untuk seluruh daftar menghasilkan penanda yang sama dengan data production (terkirim, perusahaan sama, dalam proses).
test('satu panggilan untuk seluruh daftar: penanda sama dengan data production yang disamarkan', async () => {
  const ids = fx.jobs.map((j) => j.id as string)  // semua id lowongan fixture
  const res = await status(ids)  // panggil endpoint
  assert.equal(res.status, 200, res.text)  // harapan: 200
  const s = res.body.statuses as Record<string, any>  // peta id -> status

  assert.equal(s[J('6')].sent.kind, 'same_job', 'Insider One terkirim 3 Des')  // harapan: lowongan sama sudah terkirim (3 Des)
  assert.equal(s[J('6')].sent.date_label, '3 Desember 2026')  // harapan: label tanggal
  assert.equal(s[J('6')].blocks_apply, true)  // harapan: memblokir lamaran baru

  assert.equal(s[J('5')].sent.kind, 'same_company', 'Cermati vs Cermati.com')  // harapan: perusahaan sama (nama berbeda penulisan)
  assert.equal(s[J('5')].sent.prior_company, 'Cermati.com')  // harapan: nama perusahaan sebelumnya
  assert.equal(s[J('5')].sent.date_label, '4 Desember 2026')  // harapan: tanggal

  assert.equal(s[J('2')].in_progress.stage, 'pending_approval', 'persetujuan amarbank menunggu di /approvals')  // harapan: persetujuan menunggu di halaman approvals
  assert.equal(s[J('2')].in_progress.approval_id, '30000000-0000-4000-8000-000000000002')  // harapan: id persetujuan terkait
  assert.equal(s[J('9')].in_progress.stage, 'draft')  // harapan: tahap draft
  assert.equal(s[J('8')].in_progress.stage, 'ready')  // harapan: tahap ready
  assert.equal(s[J('8')].sent.kind, 'same_company')  // harapan: juga ada kiriman perusahaan sama

  assert.equal(s[J('c')].blocks_apply, false, 'LinkedIn: kanal manual, penjaga tidak dipasang')  // harapan: kanal manual (LinkedIn) tidak diblokir
  assert.equal(s[J('c')].guard_applies, false)  // harapan: penjaga tidak berlaku
  assert.equal(s[J('f')], undefined, 'closed tanpa submitted_at tidak terhitung')  // harapan: status closed tanpa submitted_at tidak dihitung
  assert.equal(s[J('d')], undefined, 'reddit dilamar pengguna lain')  // harapan: lamaran user lain tidak terlihat
})

// Perilaku: data per user: B tidak melihat lamaran, draf, atau persetujuan A, dan sebaliknya.
// Dicegah: kebocoran riwayat lamaran antar user.
test('data per pengguna: pengguna B tidak melihat lamaran, draf, atau persetujuan pengguna A, dan sebaliknya', async () => {
  const a = await status([J('6'), J('2'), J('d')], USER_A)  // user A menanyakan tiga lowongan
  assert.deepEqual(Object.keys(a.body.statuses).sort(), [J('2'), J('6')].sort())  // harapan: hanya dua yang punya status untuk A
  const b = await status([J('6'), J('2'), J('d')], USER_B)  // user B menanyakan lowongan yang sama
  assert.deepEqual(Object.keys(b.body.statuses), [J('d')])  // harapan: B hanya melihat lowongan yang ia lamar sendiri
  assert.equal(b.body.statuses[J('d')].sent.kind, 'same_job')  // harapan: jenis same_job
})

// Perilaku: penanda "sudah dilamar" dan penjaga Setujui konsisten: posisi berbeda di perusahaan sama tidak diblokir; posisi sama tetap 409.
// Dicegah: kartu menampilkan "boleh" tetapi tombol Setujui menolak (atau sebaliknya).
test('penanda dan penjaga searah (UAT-065): beda posisi di perusahaan sama (amarbank) tidak diblokir dan Setujui berhasil; posisi sama tetap 409', async () => {
  // amarbank (Senior Product Owner) berbeda posisi dari Amar Bank yang pernah dilamar -> tidak diblokir, Setujui 200.
  const marked = (await status([J('2')])).body.statuses[J('2')]  // status lowongan beda posisi
  assert.equal(marked.sent.kind, 'same_company')  // harapan: perusahaan sama
  assert.equal(marked.blocks_apply, false)  // harapan: tidak memblokir
  const approveDiff = await api('POST', `/api/approvals/${marked.in_progress.approval_id}/approve`, { body: {} })  // Setujui persetujuan yang menunggu
  assert.equal(approveDiff.status, 200, approveDiff.text)  // harapan: 200
  assert.equal(fake.rows('automation_queue').length, 1)  // harapan: satu job masuk antrean

  // Lowongan yang sama (Insider One J('6')) tetap diblokir 409 already_applied saat Setujui.
  const sameApprovalId = '30000000-0000-4000-8000-000000000066'  // id persetujuan untuk lowongan yang sama dengan yang sudah terkirim
  fake.seed('approval_requests', {  // tanam persetujuan pending untuk lowongan Insider One
    id: sameApprovalId, user_id: USER_A.id, job_id: J('6'), application_id: '20000000-0000-4000-8000-000000000066',
    job_title: 'Software Engineer - (AI Native)', company: 'Insider One', platform: 'lever',
    cover_letter: 'Surat uji', status: 'pending', expires_at: future(),
  })
  const markedSame = (await status([J('6')])).body.statuses[J('6')]  // status lowongan yang sama
  assert.equal(markedSame.blocks_apply, true)  // harapan: memblokir
  const approveSame = await api('POST', `/api/approvals/${sameApprovalId}/approve`, { body: {} })  // coba Setujui
  assert.equal(approveSame.status, 409, approveSame.text)  // harapan: 409
  assert.equal(approveSame.body.code, 'already_applied')  // harapan: kode already_applied
  assert.equal(fake.rows('automation_queue').length, 1)  // harapan: antrean tidak bertambah
})

// Perilaku: untuk 200 lowongan, jumlah kueri database tetap kecil (dibatch) dan tidak ada yang ditolak skema.
// Dicegah: masalah N+1 (satu kueri per lowongan) yang membuat halaman lambat.
test('kueri dibatch di HTTP sungguhan: 200 lowongan tetap hanya segelintir kueri, tanpa satu pun yang ditolak skema', async () => {
  const filler = Array.from({ length: 185 }, (_, i) => ({  // tambah 185 lowongan pengisi
    id: `40000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, company: `Perusahaan ${i}`, title: `Posisi ${i}`,
    platform_source: 'greenhouse', external_url: `https://boards.greenhouse.io/p${i}/jobs/${i}`, description: 'x',
  }))
  fake.seed('jobs', filler)  // tanam pengisi
  fake.requests.length = 0  // kosongkan log request
  const ids = [...fx.jobs.map((j) => j.id as string), ...filler.map((j) => j.id)]  // gabung id fixture dan pengisi (200)
  assert.equal(ids.length, 200)  // harapan: tepat 200 id
  const res = await status(ids)  // panggil endpoint
  assert.equal(res.status, 200, res.text)  // harapan: 200

  const rest = fake.requests.filter((r) => r.table && r.op === 'select' && r.table !== 'users')  // kueri select yang tercatat selain tabel users
  const perTable = rest.reduce<Record<string, number>>((m, r) => ((m[r.table!] = (m[r.table!] ?? 0) + 1), m), {})  // hitung kueri per tabel
  // 200 id = 2 potongan. jobs: 2 (diminta) + 2 percobaan ulang tanpa kolom visibility (skema tiruan belum memuat kolom privat)
  // + 1 (nama perusahaan lamaran terkirim) + 1 (deskripsi lowongan bertanda terkirim); ai_applications: 1 (terkirim) + 2 (draf);
  // approval_requests: 2. Di production kolom visibility ada, jadi tanpa percobaan ulang.
  assert.ok((perTable.ai_applications ?? 0) <= 3, JSON.stringify(perTable))  // harapan: tabel lamaran paling banyak 3 kueri
  assert.ok((perTable.approval_requests ?? 0) <= 2, JSON.stringify(perTable))  // harapan: tabel persetujuan paling banyak 2 kueri
  assert.ok((perTable.jobs ?? 0) <= 6, JSON.stringify(perTable))  // harapan: tabel lowongan paling banyak 6 kueri
  assert.ok(rest.length <= 11, `${rest.length} kueri untuk 200 lowongan`)  // harapan: total kueri paling banyak 11
  assert.ok(fake.requests.every((r) => r.status < 400 || r.op === 'select'), 'tidak ada kueri tulis yang gagal')  // harapan: semua kueri tulis berhasil
})
