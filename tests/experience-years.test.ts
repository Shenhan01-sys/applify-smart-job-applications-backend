// Tes integrasi untuk deriveExperienceYears dan kartu "Total pengalaman kerja (tahun)" di services/approval-answers.service.ts, serta pembacaan work_experiences.
// Aturan: lama pengalaman dihitung dari tanggal riwayat kerja (periode tumpang tindih digabung), isian pengguna menang, dan nilai 0 dengan riwayat panjang tidak boleh lolos sebagai 0 berkeyakinan tinggi. Magang bisa dikecualikan.
// AI diblokir lewat guard; database dipalsukan dengan FakeDb dan pembuat db buatan sendiri. Padanan Laravel: Carbon diff dan feature test. Jalankan: npx tsx --test tests/experience-years.test.ts
import { test, afterEach } from 'node:test'  // Impor test, afterEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // Impor aiPipelineService dari ../services/ai-pipeline.service.ts
import { formAutofillService } from '../services/form-autofill.service.ts'  // Impor formAutofillService dari ../services/form-autofill.service.ts
import { deriveExperienceYears } from '../services/experience-years.ts'  // Impor deriveExperienceYears dari ../services/experience-years.ts
import { buildApprovalAnswers, confidenceLevel, mergeProfileIntoSettings, prepareApprovalAnswers } from '../services/approval-answers.service.ts'  // Impor buildApprovalAnswers, confidenceLevel, mergeProfileIntoSe... dari ../services/approval-answers.service.ts

/**
 * Tahun pengalaman kerja: dihitung dari work_experiences bila Pengaturan Otomasi dan profil tidak mengisinya,
 * dan tidak pernah dijawab 0 dengan yakin padahal ada riwayat kerja (uji klik produksi 20 November 2026: 0 dengan
 * keyakinan 95% untuk profil dengan enam pengalaman). Data SINTETIS, tanpa jaringan.
 */
const NOW = new Date('2026-11-20T10:00:00.000Z')
const blockRealAI = async () => {  // Penjaga: panggilan AI asli dilarang
  throw new Error('real AI call blocked in tests')
}
;(aiPipelineService as any).generateAnswer = blockRealAI  // Pasang penjaga pada generateAnswer
afterEach(() => {  // Sesudah setiap tes pasang ulang penjaga
  ;(aiPipelineService as any).generateAnswer = blockRealAI  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
})

// Lowongan di luar negara pelamar supaya kartu sponsor visa ikut (UAT-049); lowongan lokal diuji di tests/country-bound-cards.test.ts.
const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.', location: 'Singapore' }
const role = (start: string, end: string | null, is_current = false) => ({ start_date: start, end_date: end, is_current })  // Pembuat peran kerja uji dengan tanggal mulai dan selesai
const years = (rows: Array<Record<string, any>>, settings: Record<string, any> = {}, profileRow: Record<string, any> | null = null) =>  // Pembantu: bangun kartu dan ambil kartu pengalaman
  buildApprovalAnswers({ settings, profileRow, workExperiences: rows, profile: {}, job, now: NOW }).then((a) => a.find((x) => x.question.includes('Total pengalaman'))!)

// ───────────────────────────────────────────────────────────── deriveExperienceYears

// Tes: satu peran selesai; bulan mulai dan selesai ikut dihitung, dibulatkan ke tahun
test('deriveExperienceYears: satu peran selesai, bulan mulai dan selesai ikut dihitung, dibulatkan ke bawah', () => {
  assert.deepEqual(deriveExperienceYears([role('2020-01-01', '2021-12-01')], NOW), { months: 24, years: 2, used: 1, skipped: 0 })  // Dua puluh empat bulan menjadi dua tahun
  assert.equal(deriveExperienceYears([role('2020-01-01', '2021-11-01')], NOW)!.years, 1, '23 bulan = 1 tahun')  // Cek: deriveExperienceYears([role('2020-01-01', '2021-11-01')], NOW)!.years sama dengan 1 (23 bulan = 1 tahun)
  assert.equal(deriveExperienceYears([role('2020-01-15', '2020-06-30')], NOW)!.months, 6)  // Cek: deriveExperienceYears([role('2020-01-15', '2020-06-30')], NOW)!.months sama dengan 6
})

// Tes: peran berjalan dihitung sampai bulan ini
test('deriveExperienceYears: peran berjalan dihitung sampai bulan ini (is_current atau tanpa tanggal selesai)', () => {
  assert.equal(deriveExperienceYears([role('2024-11-01', null, true)], NOW)!.months, 25)  // Cek: deriveExperienceYears([role('2024-11-01', null, true)], NOW)!.months sama dengan 25
  assert.equal(deriveExperienceYears([role('2024-11-01', null)], NOW)!.months, 25)  // Cek: deriveExperienceYears([role('2024-11-01', null)], NOW)!.months sama dengan 25
  assert.equal(deriveExperienceYears([{ start_date: '2024-11-01', end_date: '2023-01-01', is_current: true }], NOW)!.months, 25, 'is_current menang atas tanggal selesai')  // Cek: is_current menang atas tanggal selesai
})

// Tes: periode tumpang tindih digabung, bukan dijumlah
test('deriveExperienceYears: periode tumpang tindih digabung, bukan dijumlah', () => {
  // dua peran paralel Jan 2020 - Des 2021 dan Jul 2021 - Jun 2022: gabungan Jan 2020 - Jun 2022 = 30 bulan
  const r = deriveExperienceYears([role('2020-01-01', '2021-12-01'), role('2021-07-01', '2022-06-01')], NOW)!
  assert.equal(r.months, 30)  // Cek: r.months sama dengan 30
  assert.equal(r.years, 2)  // Cek: r.years sama dengan 2
  // peran yang seluruhnya berada di dalam peran lain tidak menambah
  assert.equal(deriveExperienceYears([role('2019-01-01', '2022-12-01'), role('2020-03-01', '2020-09-01')], NOW)!.months, 48)
  // bersambung langsung (Jun lalu Jul) = satu periode, tanpa celah
  assert.equal(deriveExperienceYears([role('2020-01-01', '2020-06-01'), role('2020-07-01', '2020-12-01')], NOW)!.months, 12)
  // ada celah: celahnya tidak dihitung (Jan-Mar 2020 = 3, Jan-Mar 2022 = 3)
  assert.equal(deriveExperienceYears([role('2020-01-01', '2020-03-01'), role('2022-01-01', '2022-03-01')], NOW)!.months, 6)
  // urutan masukan tidak berpengaruh
  assert.equal(deriveExperienceYears([role('2022-01-01', '2022-03-01'), role('2020-01-01', '2020-03-01')], NOW)!.months, 6)
})

// Tes: tanggal tidak sah dilewati dan dihitung; kosong atau bukan daftar menghasilkan null
test('deriveExperienceYears: tanggal tidak sah dilewati dan dihitung; kosong atau bukan daftar = null', () => {
  const r = deriveExperienceYears(  // Hitung dengan data campur
    [role('2020-01-01', '2020-12-01'), role('bukan tanggal', '2021-01-01'), role('2030-01-01', null), role('2022-05-01', '2021-01-01'), null as any, {}],
    NOW,
  )!
  assert.deepEqual(r, { months: 12, years: 1, used: 1, skipped: 5 })  // Cek: r berisi sama persis dengan { months: 12, years: 1, used: 1, skipped: 5 }
  assert.equal(deriveExperienceYears([], NOW), null)  // Cek: deriveExperienceYears([], NOW) sama dengan null
  assert.equal(deriveExperienceYears(null, NOW), null)  // Cek: deriveExperienceYears(null, NOW) sama dengan null
  assert.equal(deriveExperienceYears('x', NOW), null)  // Cek: deriveExperienceYears('x', NOW) sama dengan null
  // tanggal selesai di masa depan dipotong ke bulan ini
  assert.equal(deriveExperienceYears([role('2026-01-01', '2027-06-01')], NOW)!.months, 11)
})

// ───────────────────────────────────────────────────────────── jawaban formulir

const SIX = [  // Enam peran kerja berurutan
  role('2024-03-01', null, true),
  role('2022-06-01', '2024-02-01'),
  role('2021-01-01', '2022-05-01'),
  role('2019-09-01', '2020-12-01'),
  role('2018-01-01', '2019-08-01'),
  role('2017-02-01', '2017-12-01'),
]

// Tes: tahun pengalaman kosong dengan enam pengalaman dihitung dari tanggal, sumber profil
test('tahun pengalaman kosong dengan enam pengalaman: dihitung dari tanggal, sumber profile, keyakinan sedang, wajib dicek', async () => {
  const a = await years(SIX, {}, { experience_years: null })  // Hitung
  // Feb 2017 - Nov 2026 tanpa celah besar: Feb-Des 2017 (11) + Jan 2018 - Nov 2026 (107) = 118 bulan = 9 tahun
  assert.equal(a.answer, '9')
  assert.equal(a.source, 'profile')  // Cek: a.source sama dengan 'profile'
  assert.equal(a.confidence, 0.7)  // Cek: a.confidence sama dengan 0.7
  assert.equal(a.needs_review, true)  // Cek: a.needs_review sama dengan true
  assert.equal(confidenceLevel(a.confidence), 'medium')  // Cek: confidenceLevel(a.confidence) sama dengan 'medium'
})

// Tes: nilai bawaan 0 di Pengaturan Otomasi dengan riwayat kerja dihitung, bukan 0 berkeyakinan tinggi
test('nilai bawaan "0" di Pengaturan Otomasi dengan riwayat kerja: dihitung, bukan 0 dengan keyakinan 95%', async () => {
  const a = await years(SIX, { years_of_experience: '0' }, { experience_years: 0 })  // Hitung
  assert.equal(a.answer, '9')  // Cek: a.answer sama dengan '9'
  assert.ok(a.confidence < 0.8)  // Cek: a.confidence < 0.8 bernilai benar
  assert.equal(a.needs_review, true)  // Cek: a.needs_review sama dengan true
  assert.notEqual(a.source, 'rule')  // Cek: a.source tidak sama dengan 'rule'
})

// Tes: isian pengguna menang; Pengaturan Otomasi positif dan profil positif tidak ditimpa hitungan
test('isian pengguna menang: Pengaturan Otomasi > 0 dan profil > 0 tidak ditimpa hitungan, keyakinan tinggi tetap', async () => {
  const fromSettings = await years(SIX, { years_of_experience: '4' }, { experience_years: 7 })  // Dari pengaturan
  assert.deepEqual([fromSettings.answer, fromSettings.source, fromSettings.needs_review], ['4', 'rule', false])
  const fromProfile = await years(SIX, {}, { experience_years: 7 })  // Dari profil
  assert.deepEqual([fromProfile.answer, fromProfile.source, fromProfile.confidence], ['7', 'profile', 0.85])
})

// Tes: riwayat kerja kurang dari setahun; jawaban 0 tetap ada tetapi rendah dan wajib dicek
test('riwayat kerja kurang dari setahun: jawaban 0 tetap ada tetapi rendah dan wajib dicek, bukan tinggi', async () => {
  const a = await years([role('2026-05-01', null, true)], { years_of_experience: '0' }, null)  // Hitung
  assert.equal(a.answer, '0')  // Cek: a.answer sama dengan '0'
  assert.equal(a.confidence, 0.4)  // Cek: a.confidence sama dengan 0.4
  assert.equal(confidenceLevel(a.confidence), 'low')  // Cek: confidenceLevel(a.confidence) sama dengan 'low'
  assert.equal(a.needs_review, true)  // Cek: a.needs_review sama dengan true
  assert.equal(a.source, 'default')  // Cek: a.source sama dengan 'default'
})

// Tes: riwayat kerja tidak terbaca dan nilai 0 tidak pernah menjadi 0 berkeyakinan tinggi
test('riwayat kerja semuanya tidak terbaca dan nilai "0": tidak pernah 0 dengan keyakinan tinggi', async () => {
  const a = await years([role('rusak', 'rusak')], { years_of_experience: '0' }, null)  // Hitung
  assert.equal(a.answer, '0')  // Cek: a.answer sama dengan '0'
  assert.equal(a.confidence, 0.4)  // Cek: a.confidence sama dengan 0.4
  assert.equal(a.needs_review, true)  // Cek: a.needs_review sama dengan true
})

// Tes: tanpa riwayat kerja sama sekali perilaku lama dipertahankan
test('tanpa riwayat kerja sama sekali: perilaku lama (nilai "0" dari pengguna tetap jawaban, kosong tetap kosong dan dicek)', async () => {
  const zero = await years([], { years_of_experience: '0' }, null)  // Nilai 0 dari pengguna tetap jawaban
  assert.deepEqual([zero.answer, zero.confidence, zero.needs_review], ['0', 0.95, false])
  const blank = await years([], {}, { experience_years: 0 })  // Kosong tetap kosong dan wajib dicek
  assert.deepEqual([blank.answer, blank.confidence, blank.needs_review], ['', 0, true])
})

// Tes: mergeProfileIntoSettings; derived hanya terisi untuk tahun pengalaman yang dihitung
test('mergeProfileIntoSettings: derived hanya terisi untuk tahun pengalaman yang dihitung', () => {
  const m = mergeProfileIntoSettings({}, { experience_years: 0, full_name: 'Budi Uji' }, SIX, NOW)  // Gabungkan profil dengan riwayat
  assert.equal(m.settings.years_of_experience, '9')  // Cek: m.settings.years_of_experience sama dengan '9'
  assert.deepEqual([...m.derived], ['years_of_experience'])  // Cek: [...m.derived] berisi sama persis dengan ['years_of_experience']
  assert.ok(m.fromProfile.has('years_of_experience') && m.fromProfile.has('first_name'))  // Cek: m.fromProfile.has('years_of_experience') && m.fromProfile.has('first_name') bernilai benar
  const fromCol = mergeProfileIntoSettings({}, { experience_years: 3 }, SIX, NOW)  // Dari kolom profil
  assert.equal(fromCol.settings.years_of_experience, '3')  // Cek: fromCol.settings.years_of_experience sama dengan '3'
  assert.equal(fromCol.derived.size, 0)  // Cek: fromCol.derived.size sama dengan 0
  // tanpa baris profil pun hitungan tetap jalan
  assert.equal(mergeProfileIntoSettings({}, null, SIX, NOW).settings.years_of_experience, '9')
})

// Tes: prepareApprovalAnswers membaca work_experiences; gagal membaca tetap membuat jawaban tanpa hitungan
test('prepareApprovalAnswers membaca work_experiences; gagal membaca = jawaban tetap dibuat tanpa hitungan', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    profiles: [{ id: 'u1', full_name: 'Budi Uji', location: 'Bandung, Indonesia', experience_years: 0 }],
    user_automation_settings: [{ user_id: 'u1', years_of_experience: '0' }],
    work_experiences: [
      { user_id: 'u1', start_date: '2015-01-01', end_date: '2018-12-01', is_current: false },
      { user_id: 'u1', start_date: '2019-02-01', end_date: null, is_current: true },
      { user_id: 'u2', start_date: '2000-01-01', end_date: '2001-01-01', is_current: false },
    ],
  })
  const rows = await prepareApprovalAnswers(db, { userId: 'u1', email: 'budi@contoh.test', jobTitle: 'BE', company: 'C' })  // Bangun kartu
  const a = rows.find((r) => r.question.includes('Total pengalaman'))!  // Kartu pengalaman
  // 2015-01..2018-12 = 48 bulan, 2019-02..sekarang: jam asli, jadi hanya dipastikan di atas 7 tahun dan bukan 0 yakin
  assert.ok(Number(a.answer) >= 7, `jawaban ${a.answer}`)
  assert.equal(a.needs_review, true)  // Cek: a.needs_review sama dengan true
  assert.equal(a.source, 'profile')  // Cek: a.source sama dengan 'profile'

  db.failOn('work_experiences', 'select')  // Paksa operasi select pada tabel work_experiences gagal (fault injection)
  const without = await prepareApprovalAnswers(db, { userId: 'u1', jobTitle: 'BE', company: 'C' })  // Tanpa lowongan
  assert.equal(without.length, 10, 'tanpa lowongan kartu sponsor visa tidak ikut (UAT-049)')
  const b = without.find((r) => r.question.includes('Total pengalaman'))!  // Kartu pengalaman
  assert.equal(b.answer, '0', 'tanpa riwayat terbaca: perilaku lama, tidak ada hitungan')  // Cek: b.answer sama dengan '0' (tanpa riwayat terbaca: perilaku lama, tidak ada hitungan)
})

// ───────────────────────────────────────────────────────────── jalur isian formulir umum

// Tes: pertanyaan tahun pengalaman tanpa data kosong dan keyakinan 0, bukan 0
test('FormAutofillService: pertanyaan tahun pengalaman tanpa data = kosong dan keyakinan 0, bukan "0" dengan 0,95', async () => {
  for (const label of ['Total years of experience', 'How many years of experience do you have?', 'Total experience']) {  // Untuk tiap label pertanyaan
    const blank = await formAutofillService.fillField({ type: 'text', label }, { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: {}, userProfile: {} } as any)  // Isi lewat FormAutofillService
    assert.equal(blank.value, '', label)  // Cek: blank.value sama dengan ''
    assert.equal(blank.confidence, 0, label)  // Cek: blank.confidence sama dengan 0
    const filled = await formAutofillService.fillField({ type: 'text', label }, { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: { years_of_experience: '5' }, userProfile: {} } as any)  // Dengan data
    assert.equal(filled.value, '5', label)  // Cek: filled.value sama dengan '5'
    assert.equal(filled.confidence, 0.95, label)  // Cek: filled.confidence sama dengan 0.95
  }
})

// Tes: excludeInternships menyaring magang dan conservativeYearOnly mencegah inflasi entri sama tahun
test('47.1 P2-5: excludeInternships menyaring magang dan conservativeYearOnly mencegah inflasi entri hanya-tahun', async () => {
  const rows = [  // Daftar peran
    { start_date: '2023-01-01', end_date: '2023-12-01', is_current: false, employment_type: 'internship', role_title: 'Software Engineer Intern' },
    { start_date: '2024-01-01', end_date: '2025-12-01', is_current: false, employment_type: 'full-time', role_title: 'Backend Engineer', notes: ['Hanya tahun yang tercantum di PDF.'] },
  ]
  const res = deriveExperienceYears(rows, NOW, { excludeInternships: true, conservativeYearOnly: true })!  // Hitung dengan opsi konservatif
  assert.equal(res.years, 1)  // Cek: res.years sama dengan 1
  assert.equal(res.months, 12)  // Cek: res.months sama dengan 12
  assert.equal(res.skipped, 1)  // Cek: res.skipped sama dengan 1

  // Jika hanya punya magang, fallback tetap menghitungnya daripada memaksakan 0
  const ans = await years([{ start_date: '2023-01-01', end_date: '2024-12-01', is_current: false, employment_type: 'internship', role_title: 'Magang Backend' }])
  assert.equal(ans.answer, '2')  // Cek: ans.answer sama dengan '2'
  assert.equal(ans.needs_review, true)  // Cek: ans.needs_review sama dengan true
})

// Tes: loadWorkExperiences mengambil notes dan employment_type, dengan fallback kolom bila skema tertinggal
test('loadWorkExperiences: mengambil notes & employment_type serta fallback kolom jika schema tertinggal', async () => {
  const { prepareApprovalAnswers } = await import('../services/approval-answers.service.js')  // Impor dinamis
  const makeDb = (workRows: Array<Record<string, any>>, missingCols: string[] = []) => {  // Pembuat database palsu yang bisa meniru kolom hilang
    const selectedCols: string[] = []  // Catatan kolom yang dipilih
    return {  // Objek database palsu
      selectedCols,
      from(table: string) {  // Meniru from(tabel)
        let cols = '*'  // Kolom yang dipilih
        const builder: any = {  // Pembangun query palsu
          select(s: string) {  // select mencatat kolom
            cols = s  // Simpan kolom
            if (table === 'work_experiences') selectedCols.push(s)  // Catat bila tabel kerja
            return builder  // Kembalikan pembangun
          },
          eq() { return builder },  // eq tidak melakukan apa-apa
          order() { return builder },  // order tidak melakukan apa-apa
          limit() { return builder.then ? builder : Promise.resolve(run()) },  // limit menjalankan query
          maybeSingle() {  // maybeSingle untuk pengaturan dan profil
            if (table === 'user_automation_settings') return Promise.resolve({ data: {} })  // Pengaturan kosong
            if (table === 'profiles') return Promise.resolve({ data: { experience_years: 0 } })  // Profil dengan nol tahun
            return Promise.resolve({ data: null })  // Lainnya kosong
          },
          then(resolve: any, reject: any) {  // Dibuat bisa di-await
            return Promise.resolve(run()).then(resolve, reject)
          },
        }
        function run() {  // Menjalankan query palsu
          if (table === 'work_experiences') {  // Khusus tabel kerja
            for (const c of missingCols) {  // Untuk tiap kolom yang meniru hilang
              if (cols.includes(c)) {  // Bila kolom diminta
                return { data: null, error: { code: '42703', message: `column work_experiences.${c} does not exist` } }  // Balas galat Postgres 42703
              }
            }
            return { data: workRows, error: null }  // Kembalikan baris kerja
          }
          return { data: [], error: null }  // Tabel lain kosong
        }
        return builder  // Kembalikan pembangun
      },
    }
  }

  const deterministicFiller = async (field: any, ctx: any) => {  // Pengisi palsu: tahun pengalaman dari pengaturan
    if (field.label === 'Total years of experience') {  // Pertanyaan tahun pengalaman
      return { value: ctx.userSettings.years_of_experience ?? '', confidence: 0.95, source: 'rule' as const, needsReview: false }
    }
    return { value: '', confidence: 0.3, source: 'default' as const, needsReview: true }  // Pertanyaan lain kosong
  }

  // 1) notes + employment_type terbaca: magang dilewati, tahun-saja dari PDF dibatasi 12 bulan/rentang
  const dbNotes = makeDb([
    { start_date: '2023-01-01', end_date: '2023-12-01', is_current: false, employment_type: 'internship', role_title: 'Intern' },
    { start_date: '2024-01-01', end_date: '2025-12-01', is_current: false, employment_type: 'full-time', role_title: 'Backend', notes: ['Bulan mulai tidak tercantum di PDF, disesuaikan ke awal tahun'] },
  ])
  const ansNotes = await prepareApprovalAnswers(dbNotes, { userId: 'u-1', jobTitle: 'Backend', company: 'PT Uji' }, deterministicFiller)  // Kartu dengan catatan kerja
  const yoeNotes = ansNotes.find((a) => a.question === 'Total pengalaman kerja (tahun)')  // Kartu pengalaman
  assert.ok(dbNotes.selectedCols[0]?.includes('notes'), 'query pertama wajib memilih kolom notes')  // Cek: dbNotes.selectedCols[0]?.includes('notes') bernilai benar (query pertama wajib memilih kolom notes)
  assert.equal(yoeNotes?.answer, '1')  // Cek: yoeNotes?.answer sama dengan '1'

  // 2) Fallback 42703 saat kolom notes belum ada, tetap pertahankan employment_type & role_title
  const dbNoNotes = makeDb(
    [
      { start_date: '2022-01-01', end_date: '2022-12-01', is_current: false, employment_type: 'internship', role_title: 'Intern' },
      { start_date: '2024-01-01', end_date: '2025-12-01', is_current: false, employment_type: 'full-time', role_title: 'Backend' },
    ],
    ['notes']
  )
  const ansNoNotes = await prepareApprovalAnswers(dbNoNotes, { userId: 'u-2', jobTitle: 'Backend', company: 'PT Uji' }, deterministicFiller)  // Kartu tanpa catatan kerja
  const yoeNoNotes = ansNoNotes.find((a) => a.question === 'Total pengalaman kerja (tahun)')  // Kartu pengalaman
  assert.equal(dbNoNotes.selectedCols.length, 2)  // Cek: dbNoNotes.selectedCols.length sama dengan 2
  assert.ok(!dbNoNotes.selectedCols[1]?.includes('notes'))  // Cek: dbNoNotes.selectedCols[1]?.includes('notes') bernilai salah
  assert.ok(dbNoNotes.selectedCols[1]?.includes('employment_type'))  // Cek: dbNoNotes.selectedCols[1]?.includes('employment_type') bernilai benar
  assert.equal(yoeNoNotes?.answer, '2', 'tanpa notes, periode penuh dihitung dan magang tetap tersaring')  // Cek: yoeNoNotes?.answer sama dengan '2' (tanpa notes, periode penuh dihitung dan magang tetap tersaring)

  // 3) Fallback ke kolom dasar bila employment_type/role_title juga belum ada
  const dbBase = makeDb([{ start_date: '2024-01-01', end_date: '2024-12-01', is_current: false }], ['notes', 'employment_type'])
  const ansBase = await prepareApprovalAnswers(dbBase, { userId: 'u-3', jobTitle: 'Backend', company: 'PT Uji' }, deterministicFiller)  // Kartu dasar
  assert.equal(dbBase.selectedCols.length, 3)  // Cek: dbBase.selectedCols.length sama dengan 3
  assert.equal(dbBase.selectedCols[2], 'start_date, end_date, is_current')  // Cek: dbBase.selectedCols[2] sama dengan 'start_date, end_date, is_current'
  assert.equal(ansBase.find((a) => a.question === 'Total pengalaman kerja (tahun)')?.answer, '1')  // Jawaban satu tahun

  // 4) Cache deteksi kolom: panggilan kedua pada instance db yang sama tidak mengulang query notes yang gagal 42703
  await prepareApprovalAnswers(dbNoNotes, { userId: 'u-2', jobTitle: 'Backend', company: 'PT Uji' }, deterministicFiller)
  assert.equal(dbNoNotes.selectedCols.length, 3, 'panggilan kedua hanya 1 kueri tanpa mengulang 42703 pada notes')  // Cek: dbNoNotes.selectedCols.length sama dengan 3 (panggilan kedua hanya 1 kueri tanpa mengulang 42703 pada notes)
  assert.ok(!dbNoNotes.selectedCols[2]?.includes('notes'))  // Cek: dbNoNotes.selectedCols[2]?.includes('notes') bernilai salah
  assert.ok(dbNoNotes.selectedCols[2]?.includes('employment_type'))  // Cek: dbNoNotes.selectedCols[2]?.includes('employment_type') bernilai benar

  // 4b) Cache tidak disegarkan oleh lalu lintas: sesudah kolom `notes` dimigrasi, tingkat penuh dicoba lagi begitu
  // TTL sejak deteksi awal lewat, walau ada panggilan di tengah-tengahnya (bug: checkedAt ikut disegarkan tiap sukses).
  const missingCols = ['notes']
  const dbMig = makeDb(  // Database palsu dengan kolom yang hilang
    [{ start_date: '2024-01-01', end_date: '2024-12-01', is_current: false, employment_type: 'full-time', role_title: 'Backend' }],
    missingCols
  )
  const realNow = Date.now  // Simpan Date.now asli
  let offsetMs = 0  // Penyesuaian waktu palsu
  Date.now = () => realNow() + offsetMs  // Ganti Date.now dengan jam yang bisa digeser
  try {  // Pastikan Date.now dipulihkan
    const ask = () => prepareApprovalAnswers(dbMig, { userId: 'u-4', jobTitle: 'Backend', company: 'PT Uji' }, deterministicFiller)  // Pembantu: panggil prepareApprovalAnswers
    await ask()  // Panggilan pertama
    assert.equal(dbMig.selectedCols.length, 2, 'deteksi awal: full gagal 42703, lalu tanpa notes')  // Cek: dbMig.selectedCols.length sama dengan 2 (deteksi awal: full gagal 42703, lalu tanpa notes)
    offsetMs = 4 * 60 * 1000  // Geser jam palsu 4 menit
    await ask()  // Panggilan kedua
    assert.equal(dbMig.selectedCols.length, 3, 'cache masih segar: satu kueri tanpa notes')  // Cek: dbMig.selectedCols.length sama dengan 3 (cache masih segar: satu kueri tanpa notes)
    assert.ok(!dbMig.selectedCols[2]?.includes('notes'))  // Cek: dbMig.selectedCols[2]?.includes('notes') bernilai salah
    missingCols.length = 0 // migrasi dijalankan
    offsetMs = 6 * 60 * 1000  // Geser jam palsu 6 menit
    await ask()  // Panggilan ketiga
    assert.equal(dbMig.selectedCols.length, 4, 'TTL lewat: langsung satu kueri penuh yang kini berhasil')  // Cek: dbMig.selectedCols.length sama dengan 4 (TTL lewat: langsung satu kueri penuh yang kini berhasil)
    assert.ok(dbMig.selectedCols[3]?.includes('notes'), 'kolom notes dicoba lagi sesudah TTL meski ada panggilan di tengah')  // Cek: dbMig.selectedCols[3]?.includes('notes') bernilai benar (kolom notes dicoba lagi sesudah TTL meski ada panggilan di tengah)
    await ask()  // Panggilan keempat
    assert.ok(dbMig.selectedCols[4]?.includes('notes'), 'cache dibersihkan: panggilan berikut tetap memilih notes')  // Cek: dbMig.selectedCols[4]?.includes('notes') bernilai benar (cache dibersihkan: panggilan berikut tetap memilih notes)
  } finally {  // finally: pembersihan tetap jalan walau tes gagal
    Date.now = realNow  // Pulihkan Date.now
  }

  // 5) DRAFT_2026-11-26_work_experiences_notes.sql memuat pre-check, add column if not exists notes text, & post-check
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')  // Impor path
  const sqlNotes = readFileSync(  // Baca file migrasi draf sebagai teks
    resolve(import.meta.dirname, '../../database/migrations/DRAFT_2026-11-26_work_experiences_notes.sql'),
    'utf8'
  )
  assert.match(sqlNotes, /ALTER TABLE public\.work_experiences[\s\S]*ADD COLUMN IF NOT EXISTS notes text/i)  // Migrasi menambah kolom notes secara idempoten
  const matches = sqlNotes.match(/FROM information_schema\.columns/gi) ?? []  // Cek ada pemeriksaan kolom sebelum dan sesudah
  assert.equal(matches.length, 2, 'harus memiliki pre-check dan post-check information_schema.columns')  // Cek: matches.length sama dengan 2 (harus memiliki pre-check dan post-check information_schema.columns)
})
