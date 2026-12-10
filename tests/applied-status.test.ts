// FILE TES: tests/applied-status.test.ts. Menguji penanda "sudah dilamar" di halaman /jobs: services/applied-status.ts (appliedStatusForJobs, cleanJobIds, MAX_APPLIED_STATUS_IDS)
// dan keselarasannya dengan penjaga lamaran ganda services/duplicate-application-guard.ts (findSubmittedDuplicate, 409 already_applied). Jenis: tes integrasi tanpa jaringan; FakeDb diisi fixture bentuk baris production nyata (disamarkan).
// Cara menjalankan: `npx tsx --test tests/applied-status.test.ts`. Konsep: tiga penanda per lowongan: sent (sudah terkirim: lowongan sama atau perusahaan sama), in_progress (draf, ready, menunggu persetujuan), blocks_apply (tombol diblokir hanya bila lowongan SAMA).
// Padanan Laravel: query agregasi dengan whereIn dan eager loading; tes memakai seeder dari fixture JSON.
import test from 'node:test'  // test: pendaftar kasus uji
import assert from 'node:assert/strict'  // assert strict
import { randomUUID } from 'node:crypto'  // randomUUID: id acak
import { readFileSync } from 'node:fs'  // readFileSync: baca fixture
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory
import { MAX_APPLIED_STATUS_IDS, appliedStatusForJobs, cleanJobIds } from '../services/applied-status.js'  // fungsi yang diuji: penanda status dan pembersih id
import { DuplicateCheckError, findSubmittedDuplicate } from '../services/duplicate-application-guard.js'  // penjaga lamaran ganda sebagai pembanding paritas

/**
 * UAT-023 / REQ-038: penanda "sudah dilamar" di /jobs. Datanya bentuk baris production nyata (disamarkan, lihat
 * fixtures/uat023-applied-status.json). Aturannya harus sama dengan penjaga lamaran ganda (409 already_applied).
 */

interface Fixture {  // bentuk fixture
  user_id: string
  other_user_id: string
  jobs: Array<Record<string, any>>
  ai_applications: Array<Record<string, any>>
  approval_requests: Array<Record<string, any>>
}
const fx = JSON.parse(readFileSync(new URL('./fixtures/uat023-applied-status.json', import.meta.url), 'utf8')) as Fixture  // fixture baris production nyata (disamarkan)
const USER = fx.user_id  // pengguna utama
const OTHER = fx.other_user_id  // pengguna lain
const J = (n: string) => `10000000-0000-4000-8000-${n.padStart(12, '0')}`

const NOW = Date.parse('2026-12-04T03:00:00Z') // sebelum persetujuan amarbank kedaluwarsa (17:42 UTC)

function seeded(extraJobs: Array<Record<string, any>> = []) {  // membuat DB palsu dari fixture, bisa menambah lowongan
  const jobs = [...fx.jobs, ...extraJobs].map(({ _sintetis, ...row }) => row)  // buang bidang penanda sintetis
  const db = new FakeDb({ jobs, ai_applications: fx.ai_applications, approval_requests: fx.approval_requests })  // DB palsu dengan tiga tabel
  const calls: string[] = []  // rekaman tabel yang dibaca (untuk menghitung kueri)
  const counted = { from: (table: string) => (calls.push(table), db.from(table)) }  // pembungkus DB yang mencatat nama tabel
  return { db, counted, calls }
}
const allIds = () => fx.jobs.map((j) => j.id as string)  // semua id lowongan fixture

// ---- cleanJobIds -----------------------------------------------------------------------------------------

// Kasus: cleanJobIds hanya menerima uuid, unik, huruf kecil; selain itu dibuang tanpa melempar.
test('cleanJobIds: hanya uuid, unik, huruf kecil; selain itu dibuang tanpa melempar', () => {
  assert.deepEqual(cleanJobIds([J('1'), J('1').toUpperCase(), 'bukan-uuid', 42, null, '', J('2')]), [J('1'), J('2')])  // campuran uuid, huruf besar, sampah
  assert.deepEqual(cleanJobIds('x'), [])  // bukan array: kosong
  assert.deepEqual(cleanJobIds(undefined), [])  // undefined: kosong
})

// ---- tiga penanda ----------------------------------------------------------------------------------------

// Kasus penanda 1: lowongan yang sama sudah terkirim: same_job, tanggal WIB, tombol diblokir.
test('lowongan yang sama sudah terkirim (Insider One, Lever): same_job + tanggal WIB, tombol diblokir', async () => {
  const { counted } = seeded()  // DB palsu
  const out = await appliedStatusForJobs(counted, USER, [J('6')], NOW)  // status satu lowongan
  const s = out[J('6')]  // hasil lowongan
  assert.equal(s.sent?.kind, 'same_job')  // jenis same_job
  assert.equal(s.sent?.submitted_at, '2026-12-03T09:47:53.601Z')  // waktu kirim
  assert.equal(s.sent?.date_label, '3 Desember 2026')  // label tanggal bahasa Indonesia (WIB)
  assert.equal(s.sent?.company, 'Insider One')  // nama perusahaan
  assert.equal(s.in_progress, null)  // tidak dalam proses
  assert.equal(s.blocks_apply, true)  // tombol diblokir
})

// Kasus penanda 2: perusahaan sama posisi berbeda: penanda info tampil, tombol TIDAK diblokir; penulisan nama perusahaan berbeda tetap dikenali.
test('perusahaan sama posisi berbeda (UAT-065): penanda info tampil, tombol TIDAK diblokir ("Cermati" vs "Cermati.com" dan "amarbank" vs "Amar Bank")', async () => {
  const { counted } = seeded()  // DB palsu
  const out = await appliedStatusForJobs(counted, USER, [J('5'), J('3')], NOW)  // dua lowongan sekaligus

  const cermati = out[J('5')]  // Cermati
  assert.equal(cermati.sent?.kind, 'same_company')  // jenis same_company
  assert.equal(cermati.sent?.company, 'Cermati', 'nama yang dilihat pengguna pada kartu ini')  // nama yang dilihat pengguna
  assert.equal(cermati.sent?.prior_company, 'Cermati.com')  // nama pada lamaran sebelumnya
  assert.equal(cermati.sent?.prior_title, 'Software Engineer In Test Automation Testing (junior- senior level)')  // judul lamaran sebelumnya
  assert.equal(cermati.sent?.date_label, '4 Desember 2026')  // tanggal
  assert.equal(cermati.guard_applies, true)  // penjaga berlaku
  assert.equal(cermati.blocks_apply, false, 'UAT-065: beda posisi di perusahaan sama boleh dilamar')  // posisi beda: tidak diblokir

  const tax = out[J('3')]  // amarbank
  assert.equal(tax.sent?.kind, 'same_company')  // same_company
  assert.equal(tax.sent?.company, 'amarbank')  // nama di kartu
  assert.equal(tax.sent?.prior_company, 'Amar Bank', 'lamaran 29 November 2026 ke Amar Bank (lowongan privat sendiri)')  // nama sebelumnya
  assert.equal(tax.sent?.date_label, '29 November 2026')  // tanggal
  assert.equal(tax.blocks_apply, false)  // tidak diblokir
})

// Kasus: persetujuan menunggu di perusahaan sama posisi berbeda: in_progress pending_approval plus same_company tanpa blokir.
test('persetujuan menunggu di perusahaan sama posisi berbeda (amarbank Lever): in_progress pending_approval + same_company tanpa blokir', async () => {
  const { counted } = seeded()  // DB palsu
  const s = (await appliedStatusForJobs(counted, USER, [J('2')], NOW))[J('2')]  // status lowongan J2
  assert.equal(s.in_progress?.stage, 'pending_approval')  // tahap menunggu persetujuan
  assert.equal(s.in_progress?.approval_id, '30000000-0000-4000-8000-000000000002')  // id persetujuan
  assert.equal(s.in_progress?.application_id, '20000000-0000-4000-8000-000000000002')  // id lamaran
  assert.equal(s.in_progress?.expires_at, '2026-12-04T17:42:45.495Z')  // batas kedaluwarsa
  assert.equal(s.sent?.kind, 'same_company')  // juga same_company
  assert.equal(s.blocks_apply, false, 'UAT-065: posisi berbeda di perusahaan yang sama tidak diblokir')  // tidak diblokir
})

// Kasus: persetujuan pending yang lewat expires_at tidak dihitung menunggu; draf ready tetap dalam proses.
test('persetujuan pending yang sudah lewat expires_at tidak dihitung sedang menunggu; draf ready tetap dalam proses', async () => {
  const { counted } = seeded()  // DB palsu
  const later = Date.parse('2026-12-04T18:00:00Z')  // waktu sesudah kedaluwarsa
  const s = (await appliedStatusForJobs(counted, USER, [J('2')], later))[J('2')]  // status
  assert.equal(s.in_progress?.stage, 'ready')  // tahap ready
  assert.equal(s.in_progress?.approval_id, null)  // tanpa id persetujuan
})

// Kasus: Amartha Yogyakarta: draf siap sekaligus perusahaan pernah dilamar untuk posisi lain: tidak diblokir.
test('Amartha Yogyakarta: draf siap (ready) sekaligus perusahaan pernah dilamar untuk posisi lain -> tidak diblokir', async () => {
  const { counted } = seeded()  // DB palsu
  const s = (await appliedStatusForJobs(counted, USER, [J('8')], NOW))[J('8')]  // status
  assert.equal(s.in_progress?.stage, 'ready')  // tahap ready
  assert.equal(s.in_progress?.application_id, '20000000-0000-4000-8000-000000000008')  // id lamaran
  assert.equal(s.sent?.kind, 'same_company')  // same_company
  assert.equal(s.sent?.prior_title, 'Data Scientist')  // judul sebelumnya
  assert.equal(s.sent?.date_label, '27 November 2026')  // tanggal
  assert.equal(s.blocks_apply, false)  // tidak diblokir
})

// Kasus: hanya draf: in_progress draft, tidak diblokir.
test('hanya draf (gitlab Greenhouse): in_progress draft, tidak diblokir', async () => {
  const { counted } = seeded()  // DB palsu
  const s = (await appliedStatusForJobs(counted, USER, [J('9')], NOW))[J('9')]  // status
  assert.equal(s.in_progress?.stage, 'draft')  // tahap draft
  assert.equal(s.sent, null)  // belum ada yang terkirim
  assert.equal(s.blocks_apply, false)  // tidak diblokir
})

// Kasus: lowongan sama sudah terkirim: sisa draf lama tidak ditampilkan sebagai sedang diproses.
test('lowongan sama sudah terkirim: sisa draf lama tidak ditampilkan sebagai "sedang diproses"', async () => {
  const { db, counted } = seeded()  // DB palsu
  db.rows('ai_applications').push({ id: randomUUID(), user_id: USER, job_id: J('6'), status: 'draft', created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' })  // tambah draf lama untuk lowongan yang sudah terkirim
  const s = (await appliedStatusForJobs(counted, USER, [J('6')], NOW))[J('6')]  // status
  assert.equal(s.sent?.kind, 'same_job')  // same_job
  assert.equal(s.in_progress, null)  // tidak ada in_progress
})

// ---- selaras dengan penjaga kirim -----------------------------------------------------------------------------

// Kasus: kanal manual (LinkedIn): penanda tampil tetapi tombol tidak diblokir, karena penjaga tidak dipasang di jalur itu.
test('kanal manual (LinkedIn): penanda tampil tetapi tombol tidak diblokir, karena penjaga tidak dipasang di jalur itu', async () => {
  const { counted } = seeded()  // DB palsu
  const s = (await appliedStatusForJobs(counted, USER, [J('c')], NOW))[J('c')]  // status
  assert.equal(s.sent?.kind, 'same_company')  // same_company
  assert.equal(s.sent?.prior_company, 'GoTo Group', 'lamaran terbaru (updated_at) ke perusahaan "goto"')  // lamaran terbaru yang dipakai
  assert.equal(s.sent?.date_label, '29 November 2026', '28 Nov 19:10 UTC = 29 Nov 02:10 WIB')  // konversi zona waktu WIB
  assert.equal(s.guard_applies, false)  // penjaga tidak berlaku di kanal ini
  assert.equal(s.blocks_apply, false)  // tidak diblokir
})

// Kasus paritas: lowongan yang diblokir (blocks_apply true) tepat sama dengan yang ditolak findSubmittedDuplicate.
test('paritas penjaga (UAT-065): lowongan yang diblokir (blocks_apply=true) tepat sama dengan yang ditolak findSubmittedDuplicate', async () => {
  const { counted } = seeded()  // DB palsu
  const out = await appliedStatusForJobs(counted, USER, allIds(), NOW)  // status semua lowongan
  let checked = 0  // penghitung lowongan yang dicek
  for (const job of fx.jobs) {  // untuk tiap lowongan
    // Lowongan privat milik pengguna lain tidak boleh dibaca pengguna ini.
    if (job.visibility === 'private' && job.created_by !== USER) continue  // lowongan privat milik orang lain dilewati
    const dup = await findSubmittedDuplicate(counted, USER, { jobId: job.id, company: job.company, jobTitle: job.title })  // cek lewat penjaga lamaran ganda
    const entry = out[job.id]  // entri penanda
    assert.equal(Boolean(entry?.blocks_apply), Boolean(dup), `${job.company} / ${job.title}`)  // blokir penanda sama dengan penolakan penjaga
    if (dup) {  // bila diblokir
      assert.equal(entry?.sent?.kind, 'same_job', `${job.company} / ${job.title}`)  // jenis same_job
      assert.equal(entry?.sent?.application_id, dup.applicationId, `${job.company} / ${job.title}`)  // id lamaran sama
      assert.equal(entry?.sent?.submitted_at, dup.submittedAt, `${job.company} / ${job.title}`)  // waktu kirim sama
    }
    checked += 1  // hitung
  }
  assert.equal(checked, fx.jobs.length - 1)  // semua dicek kecuali satu
})

// ---- data per pengguna ---------------------------------------------------------------------------------------

// Kasus: data per pengguna: lamaran pengguna lain tidak menandai lowongan ini; lowongan privat orang lain tidak dibaca.
test('data per pengguna: lamaran pengguna lain tidak menandai lowongan ini; lowongan privat orang lain tidak dibaca', async () => {
  const { counted } = seeded()  // DB palsu
  const mine = await appliedStatusForJobs(counted, USER, [J('d'), J('e')], NOW)  // status untuk pengguna utama
  assert.deepEqual(mine, {}, 'reddit dilamar pengguna lain; J(e) privat milik pengguna lain')  // kosong

  const theirs = await appliedStatusForJobs(counted, OTHER, [J('d'), J('2')], NOW)  // status untuk pengguna lain
  assert.equal(theirs[J('d')]?.sent?.kind, 'same_job')  // lowongan itu terlihat bagi pemiliknya
  assert.equal(theirs[J('2')], undefined, 'draf dan persetujuan pengguna pertama tidak terlihat oleh pengguna lain')  // draf dan persetujuan pengguna pertama tidak bocor
})

// Kasus: lowongan tanpa penanda tidak ada di hasil: lamaran closed tanpa submitted_at tidak dihitung, id tak dikenal diabaikan.
test('lowongan tanpa penanda tidak ada di hasil: lamaran closed tanpa submitted_at tidak dihitung, id tak dikenal diabaikan', async () => {
  const { counted } = seeded()  // DB palsu
  const out = await appliedStatusForJobs(counted, USER, [J('f'), J('1234'), 'bukan-uuid', randomUUID()], NOW)  // id campuran
  assert.deepEqual(out, {})  // kosong
})

// ---- kueri dibatch ----------------------------------------------------------------------------------------------

// Kasus: tanpa N+1: jumlah kueri hanya bergantung pada jumlah potongan 100 id, bukan jumlah lowongan.
test('tanpa N+1: jumlah kueri hanya bergantung pada jumlah potongan 100 id, bukan jumlah lowongan', async () => {
  const filler = Array.from({ length: 240 }, (_, i) => ({  // 240 lowongan pengisi
    id: randomUUID(), company: `Perusahaan ${i}`, title: `Posisi ${i}`, platform_source: 'greenhouse', visibility: 'public',
    created_by: null, external_url: `https://boards.greenhouse.io/p${i}/jobs/${i}`, description: 'x',
  }))
  const small = seeded()  // DB kecil
  await appliedStatusForJobs(small.counted, USER, allIds(), NOW)  // jalankan
  const big = seeded(filler)  // DB besar
  await appliedStatusForJobs(big.counted, USER, [...allIds(), ...filler.map((j) => j.id as string)], NOW)  // jalankan

  const tally = (calls: string[]) => calls.reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {})  // penghitung kueri per tabel
  // 15 lowongan = 1 potongan; 255 lowongan = 3 potongan. Tiap potongan: jobs + ai_applications + approval_requests.
  // jobs di luar potongan: 1 (nama perusahaan lamaran terkirim) + 1 (deskripsi, hanya untuk lowongan bertanda terkirim).
  assert.deepEqual(tally(small.calls), { ai_applications: 2, jobs: 3, approval_requests: 1 })  // jumlah kueri skenario kecil
  assert.deepEqual(tally(big.calls), { ai_applications: 4, jobs: 5, approval_requests: 3 })  // jumlah kueri skenario besar (hanya bertambah per potongan)
})

// Kasus: id melebihi MAX_APPLIED_STATUS_IDS dipotong (rute menolak 400 sebelum sampai sini).
test('lebih dari batas id dipotong ke MAX_APPLIED_STATUS_IDS (rute menolak dengan 400 sebelum sampai sini)', async () => {
  const { counted, calls } = seeded()  // DB palsu
  const ids = Array.from({ length: MAX_APPLIED_STATUS_IDS + 50 }, () => randomUUID())  // id acak lebih banyak dari batas
  assert.deepEqual(await appliedStatusForJobs(counted, USER, ids, NOW), {})  // tidak ada hasil
  assert.ok(calls.filter((t) => t === 'jobs').length <= 1 + Math.ceil(MAX_APPLIED_STATUS_IDS / 100))  // kueri jobs dibatasi
})

// Kasus: deskripsi dibaca untuk lowongan bertanda terkirim: guard_applies mengikuti kanal; posisi beda tidak memblokir; posisi kembar tetap same_job.
test('deskripsi dibaca untuk lowongan bertanda terkirim: guard_applies ikut kanal, same_company posisi beda tidak memblokir', async () => {
  const { db, counted } = seeded()  // DB palsu
  const row = { company: 'Cermati', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/123', visibility: 'public', created_by: null }  // bentuk baris lowongan Cermati JobStreet
  db.rows('jobs').push(  // tambah tiga lowongan
    { ...row, id: J('20'), title: 'Data Engineer', description: 'Kirim CV dan portofolio ke hrd@cermati.com paling lambat Jumat.' },
    { ...row, id: J('21'), title: 'Data Analyst', description: 'Lamar lewat portal.' },
    { ...row, id: J('22'), title: 'Software Engineer In Test Automation Testing (junior- senior level)', description: 'Lamar lewat portal.' }
  )
  const out = await appliedStatusForJobs(counted, USER, [J('20'), J('21'), J('22')], NOW)  // status
  assert.equal(out[J('20')].sent?.kind, 'same_company')  // same_company
  assert.equal(out[J('20')].guard_applies, false)  // penjaga tidak berlaku (deskripsi meminta kirim email)
  assert.equal(out[J('20')].blocks_apply, false)  // tidak diblokir
  assert.equal(out[J('21')].sent?.kind, 'same_company')  // same_company
  assert.equal(out[J('21')].guard_applies, true)  // penjaga berlaku (lamar lewat portal)
  assert.equal(out[J('21')].blocks_apply, false, 'beda posisi di perusahaan sama tidak memblokir')  // tidak diblokir karena beda posisi
  assert.equal(out[J('22')].sent?.kind, 'same_job', 'posisi kembar di perusahaan sama (beda job_id) tetap same_job')  // posisi kembar: same_job
  assert.equal(out[J('22')].blocks_apply, true)  // diblokir
})

// Kasus: guard_applies null bila tidak ada lamaran terkirim; draf saja tidak diblokir.
test('guard_applies null bila tidak ada lamaran terkirim (tidak dinilai); draf saja tidak diblokir', async () => {
  const { counted } = seeded()  // DB palsu
  const s = (await appliedStatusForJobs(counted, USER, [J('9')], NOW))[J('9')]  // status
  assert.equal(s.sent, null)  // belum ada yang terkirim
  assert.equal(s.guard_applies, null)  // penjaga tidak dinilai
  assert.equal(s.blocks_apply, false)  // tidak diblokir
})

// ---- galat -------------------------------------------------------------------------------------------------------

// Kasus: galat database dilempar (rute menjawab 500), tidak pernah dijawab sebagai tidak ada penanda.
test('galat database dilempar (rute menjawab 500), tidak pernah dijawab "tanpa penanda"', async () => {
  for (const [table, op] of [['ai_applications', 'select'], ['jobs', 'select'], ['approval_requests', 'select']] as const) {  // tiga tabel yang dibaca
    const { db, counted } = seeded()  // DB palsu
    db.failOn(table, op, 'boom')  // paksa galat select
    await assert.rejects(() => appliedStatusForJobs(counted, USER, [J('2')], NOW), (e: Error) => /lookup failed/.test(e.message), `${table} gagal`)  // harus melempar galat lookup failed
  }
  assert.ok(DuplicateCheckError)  // kelas galat penjaga tersedia
})
