// Tes unit untuk services/linkedin-import.ts (parseDateRange, explainDateRange, isDateRangeText, parseYearRange, normalizeExtraction): rentang tanggal CV dalam semua bentuk lazim.
// Jenis: unit murni, teks SINTETIS, tanpa jaringan. Jalankan: npx tsx --test tests/linkedin-import-date-ranges.test.ts
// Padanan Laravel: tes parser tanggal dengan data provider besar (satu baris tabel = satu kasus).
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap supaya hasil tes tidak berubah menurut hari
import { explainDateRange, isDateRangeText, normalizeExtraction, parseDateRange, parseYearRange } from '../services/linkedin-import.ts'  // pembaca rentang bulan/tahun, penjelas alasan gagal, pendeteksi teks rentang, pembaca rentang tahun, normalisasi

/**
 * Rentang tanggal pengalaman dalam semua bentuk lazim: bulan tanpa tahun di awal ("Aug - Dec 2025"), nama bulan
 * Indonesia dan Inggris, pemisah strip / en dash / em dash / to / s/d / sampai / hingga, penanda "sekarang", MM/YYYY,
 * ISO, dan garis miring sisa ekstraksi PDF ("Mar /2016 /- /Present"). NOW = 2026-11-20. Semua teks SINTETIS.
 */

// Pembantu: ubah hasil parseDateRange menjadi [mulai, selesai, berjalan] agar mudah dibandingkan.
const range = (raw: string) => {
  const r = parseDateRange(raw, NOW)
  return r ? [r.start, r.end, r.is_current] : null
}

// Tabel kasus sah: [teks mentah, mulai, selesai, masih berjalan].
const OK: Array<[string, string, string | null, boolean]> = [
  // bulan tanpa tahun di awal meminjam tahun dari akhir
  ['Aug - Dec 2025', '2025-08-01', '2025-12-01', false],  // bulan awal tanpa tahun, tahun dipinjam dari akhir
  ['Aug – Dec 2025', '2025-08-01', '2025-12-01', false],
  ['Aug—Dec 2025', '2025-08-01', '2025-12-01', false],  // em dash tanpa spasi
  ['Aug-Dec 2025', '2025-08-01', '2025-12-01', false],
  ['Aug to Dec 2025', '2025-08-01', '2025-12-01', false],  // kata "to"
  ['Agu - Des 2025', '2025-08-01', '2025-12-01', false],
  ['Agustus s/d Desember 2025', '2025-08-01', '2025-12-01', false],  // singkatan "s/d" dengan nama bulan panjang
  ['Jan - Mar 2026', '2026-01-01', '2026-03-01', false],
  ['Nov - Feb 2026', '2025-11-01', '2026-02-01', false],  // lintas tahun: Nov 2025 ke Feb 2026
  ['Feb - Feb 2026', '2026-02-01', '2026-02-01', false],  // bulan sama
  // dua tahun lengkap
  ['Mar 2019 - Jun 2021', '2019-03-01', '2021-06-01', false],  // tahun lengkap di kedua sisi
  ['March 2019 - June 2021', '2019-03-01', '2021-06-01', false],
  ['Maret 2019 - Juni 2021', '2019-03-01', '2021-06-01', false],  // bulan Indonesia
  ['Mei 2019 - Juli 2021', '2019-05-01', '2021-07-01', false],
  ['Okt 2019 - Nov 2021', '2019-10-01', '2021-11-01', false],  // singkatan bulan Indonesia
  ['Sept 2019 - Dec 2021', '2019-09-01', '2021-12-01', false],
  ['Mar 2019 sampai Jun 2021', '2019-03-01', '2021-06-01', false],  // "sampai"
  ['Mar 2019 sampai dengan Jun 2021', '2019-03-01', '2021-06-01', false],
  ['Mar 2019 hingga Jun 2021', '2019-03-01', '2021-06-01', false],  // "hingga"
  ['Mar 2019 s/d Jun 2021', '2019-03-01', '2021-06-01', false],
  ['Mar 2019 s.d. Jun 2021', '2019-03-01', '2021-06-01', false],  // "s.d."
  ['Mar 2019 until Jun 2021', '2019-03-01', '2021-06-01', false],  // "until"
  ['03/2019 - 06/2021', '2019-03-01', '2021-06-01', false],  // format angka bulan/tahun
  ['03/2019–06/2021', '2019-03-01', '2021-06-01', false],
  ['2019-03 - 2021-06', '2019-03-01', '2021-06-01', false],  // format ISO bulan
  ['2020-01-01 - 2021-12-31', '2020-01-01', '2021-12-01', false],  // ISO penuh: hari dibuang
  ['2019 - 2021', '2019-01-01', '2021-12-01', false],  // tahun saja
  ['2019-2021', '2019-01-01', '2021-12-01', false],
  ['2019 – 2021', '2019-01-01', '2021-12-01', false],
  ['2019 s/d 2021', '2019-01-01', '2021-12-01', false],  // "s/d" dengan tahun
  // garis miring sisa ekstraksi PDF
  ['Mar /2016 /– /Dec /2018', '2016-03-01', '2018-12-01', false],  // garis miring sisa ekstraksi PDF
  ['Jan /2021 /– /Dec /2022', '2021-01-01', '2022-12-01', false],
  ['Mar /2016 – Dec /2018', '2016-03-01', '2018-12-01', false],  // garis miring hanya di satu sisi
  // masih berjalan
  ['Sep 2023 - Present', '2023-09-01', null, true],  // sampai sekarang (Present)
  ['Sep 2023 - Now', '2023-09-01', null, true],
  ['Sep 2023 - Current', '2023-09-01', null, true],  // "Current"
  ['Sep 2023 - Currently', '2023-09-01', null, true],
  ['Sep 2023 - to date', '2023-09-01', null, true],  // "to date"
  ['Sep 2023 - Sekarang', '2023-09-01', null, true],
  ['Mei 2024 - Skrg', '2024-05-01', null, true],  // singkatan Indonesia "Skrg"
  ['Mei 2024 - skrg.', '2024-05-01', null, true],
  ['Jan 2023 s/d Skrg', '2023-01-01', null, true],  // "s/d Skrg"
  ['Sep 2023 - Saat ini', '2023-09-01', null, true],
  ['Sep 2023 - Hingga kini', '2023-09-01', null, true],  // "Hingga kini"
  ['Sep 2023 - Sampai sekarang', '2023-09-01', null, true],
  ['Sep 2023 s/d Sekarang', '2023-09-01', null, true],
  ['2024 - Sekarang', '2024-01-01', null, true],  // tahun - sekarang
  ['2024 – Present', '2024-01-01', null, true],
  ['Dec /2017 /– /Present', '2017-12-01', null, true],  // garis miring sisa PDF dengan Present
  ['Mar /2016 – Present', '2016-03-01', null, true],
  ['2020-05-01 - present', '2020-05-01', null, true],  // ISO dengan present
  ['Januari 2022 - Sekarang (2 tahun 10 bulan)', '2022-01-01', null, true],  // keterangan durasi di dalam kurung diabaikan
]

// Perilaku: semua bentuk rentang tanggal lazim terbaca.
test('parseDateRange: semua bentuk rentang tanggal lazim terbaca', () => {
  for (const [raw, start, end, current] of OK) assert.deepEqual(range(raw), [start, end, current], raw)  // tiap baris tabel harus menghasilkan nilai yang diharapkan
})

// Perilaku: tahun yang dipinjam dari akhir rentang diberi catatan untuk pengguna.
test('parseDateRange: tahun yang dipinjam dari akhir diberi catatan untuk pengguna', () => {
  const r = parseDateRange('Aug - Dec 2025', NOW)  // bulan awal tanpa tahun
  assert.ok(r?.notes.some((t) => /tahun mulai/i.test(t)))  // ada catatan tentang tahun mulai
})

// Perilaku: bentuk yang tidak boleh ditebak tetap null.
test('parseDateRange: bentuk yang tidak boleh ditebak tetap null', () => {
  for (const raw of [  // daftar masukan yang tidak boleh dibaca
    'Aug - Present', // bulan mulai tanpa tahun dan tanpa tahun akhir
    'Aug - Dec', // tidak ada tahun sama sekali
    'Oct 2026', // satu tanggal, bukan rentang
    'Jan 2027 - Present', // mulai di masa depan
    'Jan 2026 - Dec 2027', // selesai di masa depan
    'Dec 2025 - Aug 2025', // selesai sebelum mulai
    'Software Engineer - Present',
    '',
    'foo bar',
  ]) {
    assert.equal(parseDateRange(raw, NOW), null, raw)  // semuanya null
  }
})

// Perilaku: kode alasan gagal (explainDateRange).
test('explainDateRange: kode alasan gagal', () => {
  const why = (raw: string) => {  // pembantu: ambil kode alasan atau "ok"
    const r = explainDateRange(raw, NOW)
    return r.ok ? 'ok' : r.reason
  }
  assert.equal(why('Aug - Dec 2025'), 'ok')  // rentang sah
  assert.equal(why('Oct 2026'), 'unreadable')  // tak terbaca
  assert.equal(why('Jan 2027 - Present'), 'start_in_future')  // mulai di masa depan
  assert.equal(why('Jan 2026 - Dec 2027'), 'end_in_future')  // selesai di masa depan
  assert.equal(why('Dec 2025 - Aug 2025'), 'end_before_start')  // selesai sebelum mulai
})

// Perilaku: isDateRangeText hanya benar bila seluruh teks adalah rentang tanggal.
test('isDateRangeText: hanya teks yang seluruhnya rentang tanggal', () => {
  assert.equal(isDateRangeText('Mar /2016 – Present'), true)  // rentang dengan garis miring
  assert.equal(isDateRangeText('Januari 2022 - Sekarang (2 tahun)'), true)  // rentang dengan keterangan durasi
  assert.equal(isDateRangeText('Lead Engineer, Contoh Labs Feb - May 2026'), false)  // judul pengalaman + tanggal: bukan
  assert.equal(isDateRangeText('Led a team of 5 in 2019'), false)  // kalimat dengan tahun: bukan
})

// Perilaku: parseYearRange (pendidikan) membaca bentuk rentang tahun dan penanda masih berjalan.
test('parseYearRange (pendidikan): bentuk rentang tahun dan penanda masih berjalan yang lazim', () => {
  const ranges: Array<[string, number, number | 'present' | null]> = [  // tabel [teks, tahun mulai, tahun akhir]
    ['2019 - 2023', 2019, 2023],  // strip biasa
    ['2019-2023', 2019, 2023],
    ['2019 – 2023', 2019, 2023],
    ['2019 to 2023', 2019, 2023],  // kata "to"
    ['2019 sampai 2023', 2019, 2023],
    ['2019 s/d 2023', 2019, 2023],  // "s/d"
    ['Agustus 2019 s/d Juli 2023', 2019, 2023],
    ['Agu 2019 - Jul 2023', 2019, 2023],  // nama bulan singkat
    ['08/2019 - 07/2023', 2019, 2023],  // bulan/tahun
    ['2019-08 - 2023-07', 2019, 2023],
    ['2022 - Present', 2022, 'present'],  // sampai Present
    ['2022 - Currently', 2022, 'present'],
    ['2022 - Hingga kini', 2022, 'present'],  // "Hingga kini"
    ['2022 - Sampai saat ini', 2022, 'present'],
    ['2022 - to date', 2022, 'present'],  // "to date"
    ['2022 s/d Sekarang', 2022, 'present'],
    ['2023', 2023, null],  // satu tahun saja: akhir null
  ]
  for (const [raw, start, end] of ranges) {  // uji tiap baris tabel
    const got = parseYearRange(raw)  // baca rentang tahun
    assert.deepEqual([got?.start, got?.end], [start, end], raw)  // hasil sesuai harapan
  }
})

// Teks sumber PDF palsu dan pembantu normalisasi untuk daftar pengalaman.
const src = 'Contoh Digital | Lead Engineer | Bandung'
const norm = (experiences: unknown[]) => normalizeExtraction({ experiences }, { sourceText: src, now: NOW })

// Perilaku: "Feb - May 2026" dari model tidak lagi membuang pengalaman.
test('normalizeExtraction: "Feb - May 2026" dari model tidak lagi membuang pengalaman', () => {
  const n = norm([{ company: 'Contoh Digital', title: 'Lead Engineer', date_range: 'Feb - May 2026' }])  // satu pengalaman dengan rentang bulan tanpa tahun awal
  assert.deepEqual(n.experiences.map((e) => [e.start_date, e.end_date, e.is_current]), [['2026-02-01', '2026-05-01', false]])  // tanggal terbaca
  assert.equal(n.dropped.experiences, 0)  // tidak ada yang dibuang
})

// Perilaku: jabatan sama di perusahaan sama pada dua periode keduanya dipertahankan; duplikat persis dibuang.
test('normalizeExtraction: jabatan sama di perusahaan sama pada dua periode keduanya dipertahankan, duplikat persis dibuang', () => {
  const n = norm([  // tiga entri: dua periode berbeda, satu duplikat
    { company: 'Contoh Digital', title: 'Lead Engineer', date_range: 'Feb 2019 - Dec 2021' },
    { company: 'Contoh Digital', title: 'Lead Engineer', date_range: 'May 2024 - Present' },
    { company: 'Contoh Digital', title: 'Lead Engineer', date_range: 'May 2024 - Present' },
  ])
  assert.equal(n.experiences.length, 2)  // dua yang unik
  assert.equal(n.dropped.experiences, 1)  // satu duplikat dibuang
})

// Perilaku: "Skrg" di tahun akhir berarti masih berjalan.
test('tahun akhir singkatan Skrg berarti masih berjalan', () => {
  const r = parseYearRange('2022 - Skrg')  // baca rentang tahun
  assert.ok(r)  // hasil ada
  assert.equal(r!.start, 2022)  // mulai 2022
  assert.equal(r!.end, 'present')  // akhir 'present'
})
