// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// Tes unit: enrichJob (services/job-detail.service.ts) memakai halaman Dealls asli (fixture) dan baris jobs production asli: syarat dibaca dari halaman, penanda detail_state ditulis hanya bila kolomnya ada.
// Jenis: unit dengan FakeDb dan fetch portal palsu (tests/helpers/deallsBl005.ts); tanpa jaringan. Jalan: `npx tsx --test` pada file ini.
// Konsep: fixture = salinan data nyata yang tidak diubah; FakeDb.writes mencatat tiap tulisan sehingga tes bisa memastikan "tidak ada tulisan" atau "tepat satu tulisan".
import { test } from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb
import { enrichJob, hasRealRequirements, isDetailComplete, parseJobPage, requirementsList } from '../services/job-detail.service.ts'  // enrichJob dan fungsi bantu penilaian kelengkapan detail
import { BITHEALTH_ANALYST_KEY, BITHEALTH_AI_KEY, DEXA_KEY, fakePortalFetch, pageHtml, prodRows, withState } from './helpers/deallsBl005.ts'  // fixture dan fetch portal palsu

/**
 * BL-005 dan BL-022: enrichJob dengan halaman Dealls ASLI (diambil 4 Des 2026) dan baris jobs production asli.
 *  - Halaman nyata memberi syarat dan deskripsi panjang untuk lowongan yang di production hanya berisi ringkasan.
 *  - Penanda jobs.detail_state hanya ditulis bila kolomnya ada di baris (sesudah migrasi); sebelumnya tidak pernah.
 */

const [DEXA, ANALYST, SENIOR_AI] = prodRows  // tiga baris production: Dexa, analis BitHealth, AI senior

// run(): jalankan enrichJob pada satu baris dengan portal palsu, lalu kembalikan hasil, DB, portal, dan baris tersimpan.
const run = async (row: Record<string, any>, portal = fakePortalFetch(), db = new FakeDb({ jobs: [row] })) => {
  const res = await enrichJob(db as any, row.id, { fetchImpl: portal.impl })  // panggil enrichJob dengan fetch palsu
  return { res, db, portal, stored: db.rows('jobs')[0] }  // kembalikan semuanya untuk assert
}

// Perilaku: halaman Dexa memberi 7 syarat nyata (bukan tag "QA Automation") dan deskripsi di atas 600 karakter.
// Dicegah: kartu lowongan menilai kecocokan hanya dari tag ringkas sehingga skornya menyesatkan.
test('halaman nyata Dexa: syarat dibaca dari halaman, bukan tag "QA Automation"; deskripsi melewati 600 karakter', async () => {
  // Production: description 68 karakter, requirements ["QA Automation"] (tag dari hasil pencarian).
  assert.equal(DEXA.description.length, 68)  // data production: deskripsi hanya 68 karakter
  assert.equal(isDetailComplete(DEXA), false)  // harapan: belum lengkap
  const { res, stored } = await run(withState(DEXA, 'pending'))  // jalankan dengan penanda pending
  assert.equal(res.enriched, true)  // harapan: diperbarui
  assert.equal(res.reason, 'detail lowongan diperbarui')  // harapan: alasan "detail lowongan diperbarui"
  const reqs = requirementsList(stored.requirements)  // daftar syarat
  assert.equal(reqs.length, 7)  // harapan: 7 syarat
  assert.ok(!reqs.includes('QA Automation'))  // harapan: tag lama hilang
  assert.ok(reqs.includes('Strong knowledge with programming language and algorithm (PHP, CSS, Javascript, MySQL database, Java)'))  // harapan: syarat nyata ada
  assert.ok(stored.description.length >= 600, `deskripsi ${stored.description.length}`)  // harapan: deskripsi panjang
  assert.match(stored.description, /Kualifikasi\n/)  // harapan: ada bagian "Kualifikasi"
  assert.equal(hasRealRequirements(reqs), true)  // harapan: syarat nyata terdeteksi
  assert.equal(isDetailComplete(stored), true)  // harapan: baris sekarang dianggap lengkap
  assert.equal(stored.detail_state, 'complete')  // harapan: detail_state complete
})

// Perilaku: analis BitHealth yang skills-nya kosong mendapat 5 syarat dari halaman.
test('BL-022: BitHealth Associate Data Analyst (skills kosong di pencarian, requirements []) mendapat 5 syarat dari halaman', async () => {
  assert.deepEqual(ANALYST.requirements, [])  // syarat awal kosong
  const { res, stored } = await run(withState(ANALYST, 'pending'), fakePortalFetch())  // jalankan
  assert.equal(res.enriched, true)  // harapan: diperbarui
  const reqs = requirementsList(stored.requirements)  // daftar syarat
  assert.equal(reqs.length, 5)  // harapan: 5
  assert.ok(reqs.includes('Proficiency in SQL (BigQuery, PostgreSQL, SQLServer).'))  // harapan: syarat SQL ada
  assert.ok(reqs.includes('Experience with data visualization tools (Power BI, Looker, Super Set).'))  // harapan: syarat visualisasi ada
  assert.ok(stored.description.length >= 600)  // harapan: deskripsi panjang
  assert.equal(stored.detail_state, 'complete')  // harapan: complete
})

// Perilaku: tag "Business Analyst" pada AI Engineer diganti 7 syarat nyata.
test('BitHealth Senior AI Engineer: tag "Business Analyst" diganti 7 syarat nyata (Python, TensorFlow, PyTorch, AWS, ...)', async () => {
  const { stored } = await run(withState(SENIOR_AI, 'pending'))  // jalankan
  const reqs = requirementsList(stored.requirements)  // daftar syarat
  assert.equal(reqs.length, 7)  // harapan: 7
  assert.ok(!reqs.includes('Business Analyst'))  // harapan: tag lama hilang
  assert.match(reqs.join('\n'), /Python and ML frameworks \(e\.g\., TensorFlow, PyTorch, Scikit-learn\)/)  // harapan: memuat syarat Python dan kerangka ML
  assert.ok(stored.description.length >= 1000)  // harapan: deskripsi sangat panjang
})

// Perilaku: pada skema sebelum migrasi (tanpa kolom detail_state) isi diperbarui tetapi kolom itu tidak ditulis.
// Dicegah: update gagal karena mengirim kolom yang belum ada di database.
test('skema sebelum migrasi (baris tanpa kolom detail_state): isi lowongan diperbarui, kolom detail_state TIDAK ditulis', async () => {
  assert.ok(!('detail_state' in DEXA), 'baris production asli belum punya kolomnya')  // baris production belum punya kolom itu
  const { res, db, stored } = await run(DEXA)  // jalankan tanpa penanda
  assert.equal(res.enriched, true)  // harapan: diperbarui
  assert.equal(db.writes.length, 1)  // harapan: tepat satu tulisan
  assert.ok(!('detail_state' in (db.writes[0].payload as object)), 'kolom yang belum ada tidak boleh ikut dikirim')  // harapan: payload tanpa detail_state
  assert.ok(!('detail_state' in stored))  // harapan: tersimpan tanpa kolom itu
  assert.equal(stored.requirements.length, 7)  // harapan: syarat terisi
})

// Perilaku: cache skema lama menolak detail_state: isi dan penutupan tetap tersimpan setelah diulang tanpa penanda.
test('cache schema lama menolak detail_state: isi dan penutupan tetap tersimpan setelah mengulang tanpa penanda', async () => {
  for (const status of [200, 404]) {  // uji dua kasus: halaman 200 dan 404
    const row = withState(DEXA, 'pending')  // baris pending
    const db = new FakeDb({ jobs: [row] })  // FakeDb
    const rejected: unknown[] = []  // penanda yang ditolak
    const client = {  // klien pembungkus
      from(table: string) {  // from(table)
        const query = db.from(table)  // query asli
        return {
          select: query.select.bind(query),  // select asli
          update(patch: Record<string, unknown>) {  // update palsu
            if (!('detail_state' in patch)) return query.update(patch)  // tanpa penanda: teruskan
            rejected.push(patch.detail_state)  // catat penanda yang ditolak
            const error = { code: 'PGRST204', message: "Could not find the 'detail_state' column of 'jobs' in the schema cache" }  // error PGRST204 seperti PostgREST
            return { eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error }) }) }) }  // kembalikan error
          },
        }
      },
    }
    const portal = fakePortalFetch({ status: { [DEXA_KEY]: status } })  // portal palsu dengan status tertentu
    const res = await enrichJob(client as any, row.id, { fetchImpl: portal.impl })  // jalankan enrichJob
    const stored = db.rows('jobs')[0]  // baris tersimpan
    assert.deepEqual(rejected, [status === 200 ? 'complete' : 'unavailable'])  // harapan: penanda yang ditolak sesuai kasus
    assert.equal(db.writes.length, 1)  // harapan: satu tulisan sukses
    assert.ok(!('detail_state' in (db.writes[0].payload as object)))  // harapan: tulisan tanpa penanda
    assert.equal(stored.detail_state, 'pending')  // harapan: penanda lama tetap pending
    if (status === 200) {
      assert.equal(res.enriched, true)  // kasus 200: diperbarui
      assert.equal(stored.requirements.length, 7)  // harapan: 7 syarat
    } else {
      assert.equal(stored.status, 'closed')  // kasus 404: ditutup
    }
  }
})

// Perilaku: gagal sementara (HTTP 500) tidak menulis apa pun dan penanda tetap pending.
// Dicegah: kegagalan jaringan sesaat dianggap lowongan hilang.
test('gagal sementara (HTTP 500): tidak ada tulisan sama sekali dan penanda tetap pending, dicoba lagi lain kali', async () => {
  const portal = fakePortalFetch({ status: { [DEXA_KEY]: 500 } })  // portal menjawab 500
  const { res, db, stored } = await run(withState(DEXA, 'pending'), portal)  // jalankan
  assert.equal(res.enriched, false)  // harapan: tidak diperbarui
  assert.equal(res.reason, 'gagal mengambil detail')  // harapan: alasan gagal mengambil detail
  assert.equal(db.writes.length, 0)  // harapan: tidak ada tulisan
  assert.equal(stored.detail_state, 'pending')  // harapan: tetap pending
  assert.deepEqual(stored.requirements, ['QA Automation'])  // harapan: syarat lama utuh
})

// Perilaku: halaman 404 menutup lowongan dan menandai unavailable dalam satu tulisan; tanpa kolom, tulisan hanya status.
test('halaman 404: lowongan ditutup dan ditandai unavailable dalam SATU tulisan; tanpa kolom, tulisan tetap hanya status', async () => {
  const withCol = await run(withState(DEXA, 'pending'), fakePortalFetch({ status: { [DEXA_KEY]: 404 } }))  // DB dengan kolom
  assert.equal(withCol.res.reason, 'lowongan sudah ditutup di situs asal')  // harapan: alasan lowongan ditutup
  assert.equal(withCol.stored.status, 'closed')  // harapan: status closed
  assert.equal(withCol.stored.detail_state, 'unavailable')  // harapan: unavailable
  assert.equal(withCol.db.writes.length, 1)  // harapan: satu tulisan

  const noCol = await run(DEXA, fakePortalFetch({ status: { [DEXA_KEY]: 404 } }))  // DB tanpa kolom
  assert.equal(noCol.stored.status, 'closed')  // harapan: closed
  assert.ok(!('detail_state' in (noCol.db.writes[0].payload as object)))  // harapan: tanpa detail_state
})

// Perilaku: halaman terbaca tetapi bukan lowongan yang dikenali: unavailable, isi lowongan tidak berubah.
test('halaman terbaca tetapi bukan lowongan yang dikenali: unavailable (tulisan penanda saja), isi lowongan tidak berubah', async () => {
  const portal = fakePortalFetch({ html: { [BITHEALTH_ANALYST_KEY]: '<html><head></head><body>Tidak ada data lowongan</body></html>' } })  // HTML palsu tanpa data lowongan
  const { res, db, stored } = await run(withState(ANALYST, 'pending'), portal)  // jalankan
  assert.equal(res.enriched, false)  // harapan: tidak diperbarui
  assert.equal(res.reason, 'detail tidak ditemukan')  // harapan: alasan detail tidak ditemukan
  assert.equal(stored.detail_state, 'unavailable')  // harapan: unavailable
  assert.deepEqual(db.writes.map((w) => w.payload), [{ detail_state: 'unavailable' }])  // harapan: tulisan hanya penanda
  assert.equal(stored.description, ANALYST.description)  // harapan: deskripsi tetap
})

// Perilaku: baris yang sudah lengkap tetapi masih pending: halaman dibaca sekali, penanda jadi complete, sesudah itu tanpa tulisan.
test('baris sudah lengkap tetapi masih pending: halaman dibaca sekali, penanda jadi complete; sesudah itu tidak ada tulisan lagi', async () => {
  const done = (await run(withState(DEXA, 'pending'))).stored  // baris hasil enrich
  const db = new FakeDb({ jobs: [withState({ ...done }, 'pending')] })  // FakeDb dengan baris lengkap ditandai pending
  const portal = fakePortalFetch()  // portal
  const first = await enrichJob(db as any, done.id, { fetchImpl: portal.impl })  // enrich pertama
  assert.equal(first.enriched, false)  // harapan: tidak ada perubahan isi
  assert.equal(first.reason, 'sudah lengkap')  // harapan: alasan sudah lengkap
  assert.equal(db.rows('jobs')[0].detail_state, 'complete')  // harapan: penanda jadi complete
  assert.equal(db.writes.length, 1)  // harapan: satu tulisan
  const second = await enrichJob(db as any, done.id, { fetchImpl: portal.impl })  // enrich kedua
  assert.equal(second.reason, 'sudah lengkap')  // harapan: tetap sudah lengkap
  assert.equal(db.writes.length, 1, 'sudah complete: tanpa tulisan')  // harapan: tidak ada tulisan baru
})

// Perilaku: halaman tanpa bagian syarat dianggap complete (bukan dicoba terus); syarat tag lama dibiarkan.
test('halaman tanpa bagian syarat (syarat memang kosong): complete, bukan dicoba terus. Bentuk asli, requirements dikosongkan', async () => {
  const noReq = pageHtml(BITHEALTH_AI_KEY, (nd) => {  // HTML dengan requirements dikosongkan
    const job = nd.props.pageProps.dehydratedState.queries[0].state.data  // ambil data lowongan di struktur halaman
    job.requirements = null  // kosongkan syarat
  })
  const portal = fakePortalFetch({ html: { [BITHEALTH_AI_KEY]: noReq } })  // portal dengan HTML itu
  const first = await run(withState(SENIOR_AI, 'pending'), portal)  // jalankan
  // Deskripsi dari tanggung jawab terisi; syarat tag lama dibiarkan karena halaman tidak punya penggantinya.
  assert.equal(first.res.enriched, true)  // harapan: deskripsi diperbarui
  assert.ok(first.stored.description.length >= 600)  // harapan: deskripsi panjang
  assert.equal(first.stored.detail_state, 'complete')  // harapan: complete
  assert.deepEqual(first.stored.requirements, ['Business Analyst'])  // harapan: syarat tag lama dipertahankan
  // Panggilan kedua: tidak ada yang baru, penanda sudah complete, tanpa tulisan.
  const before = first.db.writes.length  // jumlah tulisan sebelum
  const again = await enrichJob(first.db as any, SENIOR_AI.id, { fetchImpl: portal.impl })  // enrich kedua
  assert.equal(again.enriched, false)  // harapan: tidak ada data baru
  assert.equal(again.reason, 'tidak ada data baru')  // harapan: alasan tidak ada data baru
  assert.equal(first.db.writes.length, before)  // harapan: tidak ada tulisan baru
})

// Perilaku: kegagalan menyimpan penanda tidak melempar dan tidak mengubah hasil.
test('gagal menyimpan penanda (galat update) tidak melempar dan tidak mengubah hasil', async () => {
  const done = (await run(withState(DEXA, 'pending'))).stored  // baris lengkap
  const db = new FakeDb({ jobs: [withState({ ...done }, 'pending')] })  // FakeDb pending
  db.failOn('jobs', 'update', 'boom')  // paksa update gagal
  const res = await enrichJob(db as any, done.id, { fetchImpl: fakePortalFetch().impl })  // jalankan
  assert.equal(res.status, 'ok')  // harapan: status ok
  assert.equal(res.enriched, false)  // harapan: tidak diperbarui
  assert.equal(res.reason, 'sudah lengkap')  // harapan: alasan sudah lengkap
  assert.equal(db.rows('jobs')[0].detail_state, 'pending')  // harapan: penanda tetap pending
})

// Perilaku: parseJobPage pada halaman nyata menghasilkan syarat tidak kosong untuk ketiga lowongan.
test('parseJobPage dengan halaman nyata: tiga lowongan menghasilkan syarat bukan kosong (data masukan skor di kartu)', () => {
  for (const [key, n] of [[DEXA_KEY, 7], [BITHEALTH_ANALYST_KEY, 5], [BITHEALTH_AI_KEY, 7]] as const) {  // kunci dan jumlah syarat yang diharapkan
    const d = parseJobPage('dealls', pageHtml(key))  // parse halaman
    assert.ok(d, key)  // harapan: hasil ada
    assert.equal(d!.requirements.length, n, key)  // harapan: jumlah syarat
    assert.ok(d!.descriptionText.length >= 600, key)  // harapan: deskripsi panjang
  }
})
