// Tes unit untuk services/linkedin-import.ts dan linkedin-import.service.ts: rincian alasan item yang dibuang saat validasi hasil impor CV.
// Jenis: unit murni dan layanan dengan LLM palsu; teks SINTETIS. Jalankan: npx tsx --test tests/linkedin-import-drop-reasons.test.ts
// Latar: log hanya memuat kode dan hitungan (tanpa isi PDF) agar impor yang kehilangan item bisa didiagnosis dari produksi.
// Padanan Laravel: tes validator yang melaporkan alasan penolakan per baris, dengan Log::spy() untuk memastikan data pribadi tidak ikut tercatat.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { NOW } from './helpers/linkedinFixture.ts'  // NOW: tanggal tetap
import { EDUCATION_DROP_REASONS, EXPERIENCE_DROP_REASONS, emptyDropReasons, mergeDropReasons, normalizeExtraction } from '../services/linkedin-import.ts'  // daftar kode alasan, pembuat penghitung kosong, penggabung, dan normalisasi
import { LinkedInImportService } from '../services/linkedin-import.service.ts'  // layanan impor PDF

/**
 * Rincian alasan item terbuang saat validasi (kode dan hitungan saja, tanpa isi PDF), dicatat di log `import_done`
 * supaya impor yang kehilangan item bisa didiagnosis dari produksi. Jumlah semua alasan harus sama dengan
 * `dropped`. Semua teks SINTETIS. Tanpa jaringan. NOW = 2026-11-20.
 */

// Teks sumber PDF palsu: satu pengalaman dan satu pendidikan.
const SRC = [
  'Rina Contoh', 'Bandung',
  'EXPERIENCE', 'Backend Engineer | Contoh Labs | Mar 2016 - Present',
  'EDUCATION', 'Universitas Contoh Nusantara | S1 Sistem Informasi | 2019 - 2023',
].join('\n')
const norm = (raw: unknown) => normalizeExtraction(raw, { sourceText: SRC, now: NOW })  // normalisasi dengan teks sumber di atas
const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0)  // jumlahkan semua nilai penghitung

// Perilaku: semua kode alasan ada dengan nilai 0, bentuk stabil untuk log.
test('emptyDropReasons: semua kode ada dengan nilai 0, bentuk stabil untuk log', () => {
  const z = emptyDropReasons()  // penghitung kosong
  assert.deepEqual(Object.keys(z.experiences), [...EXPERIENCE_DROP_REASONS])  // kunci pengalaman sama dengan daftar kode
  assert.deepEqual(Object.keys(z.education), [...EDUCATION_DROP_REASONS])  // kunci pendidikan sama dengan daftar kode
  assert.equal(sum(z.experiences) + sum(z.education) + sum(z.adjusted), 0)  // jumlah semua nol
})

// Perilaku: tiap penyebab terbuang pada pengalaman punya kode sendiri dan total sama dengan dropped.experiences.
test('pengalaman: tiap penyebab terbuang punya kode sendiri dan jumlahnya sama dengan dropped.experiences', () => {
  const ok = { company: 'Contoh Labs', title: 'Backend Engineer', date_range: 'Mar 2016 - Present' }  // pengalaman sah sebagai dasar variasi
  const n = norm({  // sebelas pengalaman: sepuluh bermasalah, satu sah, satu duplikat
    experiences: [
      'bukan objek',  // bukan objek
      { ...ok, company: '' },  // perusahaan kosong
      { ...ok, title: '' },  // jabatan kosong
      { ...ok, company: 'C'.repeat(130) },  // nama perusahaan terlalu panjang
      { ...ok, company: 'Perusahaan Karangan' },  // perusahaan tidak ada di PDF
      { ...ok, title: 'Chief Imagination Officer' },  // jabatan tidak ada di PDF
      { ...ok, date_range: 'tidak ada tanggal' },  // tanggal tidak terbaca
      { ...ok, date_range: 'Jan 2027 - Present' },  // mulai di masa depan
      { ...ok, date_range: 'Jan 2026 - Dec 2027' },  // selesai di masa depan
      { ...ok, date_range: 'Dec 2025 - Aug 2025' },  // selesai sebelum mulai
      ok,
      ok, // duplikat persis
    ],
  })
  assert.equal(n.experiences.length, 1)  // hanya satu yang lolos
  assert.deepEqual(n.dropReasons.experiences, {  // tiap kode tercatat satu kali
    not_object: 1, no_company: 1, no_title: 1, too_long: 1, not_grounded_company: 1, not_grounded_title: 1,
    date_unreadable: 1, date_start_future: 1, date_end_future: 1, date_end_before_start: 1, duplicate: 1, over_limit: 0,
  })
  assert.equal(sum(n.dropReasons.experiences), n.dropped.experiences)  // jumlah alasan = jumlah terbuang
})

// Perilaku: tiap penyebab terbuang pada pendidikan punya kode sendiri dan total sama dengan dropped.education.
test('pendidikan: tiap penyebab terbuang punya kode sendiri dan jumlahnya sama dengan dropped.education', () => {
  const ok = { school: 'Universitas Contoh Nusantara', degree: 'S1', field: 'Sistem Informasi', years: '2019 - 2023' }  // pendidikan sah sebagai dasar variasi
  const n = norm({  // normalisasi tiap variasi
    education: [
      'bukan objek',  // bukan objek
      { ...ok, school: '' },  // sekolah kosong
      { ...ok, school: 'U'.repeat(130) },  // sekolah terlalu panjang
      { ...ok, school: 'Universitas Karangan Abadi' },  // sekolah tidak ada di PDF
      { ...ok, degree: '', field: '' },  // gelar dan bidang kosong
      { ...ok, years: null },  // tanpa tahun
      { ...ok, years: '2030' }, // satu tahun di masa depan
      { ...ok, years: '2019 -' }, // rentang menggantung
      { ...ok, years: '2023 - 2019' },  // tahun akhir sebelum mulai
      { ...ok, years: '2019 - 2090' },  // tahun akhir tak masuk akal
      ok,
      ok, // duplikat persis
    ],
  })
  assert.equal(n.education.length, 1)  // satu yang lolos
  assert.deepEqual(n.dropReasons.education, {  // tiap kode tercatat
    not_object: 1, no_school: 1, school_too_long: 1, not_grounded_school: 1, no_degree: 1, degree_too_long: 0, no_years: 1,
    start_year_invalid: 1, single_year_unclear: 1, end_year_invalid: 2, duplicate: 1, over_limit: 0,
  })
  assert.equal(sum(n.dropReasons.education), n.dropped.education)  // jumlah alasan = jumlah terbuang
})

// Perilaku: nilai yang diperbaiki tanpa membuang item dihitung terpisah (adjusted).
test('pendidikan: nilai yang diperbaiki tanpa membuang item dihitung terpisah (adjusted)', () => {
  const n = norm({  // normalisasi tiga pendidikan dengan masalah ringan
    education: [
      { school: 'Universitas Contoh Nusantara', degree: 'Master of Fiction', field: 'Sistem Informasi', years: '2019 - 2023' }, // gelar tidak ada di PDF
      { school: 'Universitas Contoh Nusantara', degree: 'S1', field: 'Bidang Karangan', years: '2018 - 2022' }, // bidang tidak ada di PDF
      { school: 'Universitas Contoh Nusantara', degree: '', field: 'Sistem Informasi', years: '2017 - 2021' }, // bidang naik jadi gelar
    ],
  })
  assert.equal(n.education.length, 3)  // ketiganya tetap masuk
  assert.equal(n.dropped.education, 0)  // tidak ada yang dibuang
  assert.deepEqual(n.dropReasons.adjusted, { degree_not_grounded: 1, field_not_grounded: 1, degree_from_field: 2 })  // tiga jenis perbaikan tercatat
})

// Perilaku: jumlah melebihi batas dihitung sebagai over_limit.
test('melebihi batas jumlah dihitung sebagai over_limit', () => {
  const experiences = Array.from({ length: 35 }, (_, i) => ({ company: 'Contoh Labs', title: 'Backend Engineer', date_range: `Jan ${1990 + i} - Dec ${1990 + i}` }))  // 35 pengalaman sama
  const n = norm({ experiences })
  assert.equal(n.experiences.length, 30)  // hanya 30 disimpan
  assert.equal(n.dropReasons.experiences.over_limit, 5)  // lima dihitung over_limit
  assert.equal(sum(n.dropReasons.experiences), n.dropped.experiences)  // jumlah alasan = jumlah terbuang
})

// Perilaku: mergeDropReasons menjumlahkan tiap kode.
test('mergeDropReasons menjumlahkan tiap kode', () => {
  const a = emptyDropReasons()  // dua penghitung kosong
  const b = emptyDropReasons()
  a.education.no_years = 2  // a.no_years = 2
  b.education.no_years = 1  // b.no_years = 1
  b.education.no_degree = 4
  b.adjusted.degree_from_field = 3
  const m = mergeDropReasons(a, b)  // gabungkan
  assert.deepEqual([m.education.no_years, m.education.no_degree, m.adjusted.degree_from_field, m.experiences.duplicate], [3, 4, 3, 0])  // hasil: 3, 4, 3, 0
})

// Perilaku: log import_done memuat dropReasons berupa kode dan angka, tanpa isi PDF.
test('log import_done memuat dropReasons: hanya kode dan angka, tanpa isi PDF', async () => {
  const lines: string[] = []  // penampung baris log
  const svc = new LinkedInImportService({  // layanan dengan semua dependensi palsu
    now: () => NOW,
    log: (l) => lines.push(l),  // log ditangkap ke array
    extractPages: async () => [SRC],  // pembaca teks palsu mengembalikan teks sumber
    llm: async () => ({  // LLM palsu: satu pengalaman sah dan satu karangan
      text: JSON.stringify({
        full_name: 'Rina Contoh',
        experiences: [
          { company: 'Contoh Labs', title: 'Backend Engineer', date_range: 'Mar 2016 - Present' },
          { company: 'Perusahaan Karangan', title: 'Backend Engineer', date_range: 'Mar 2016 - Present' },
        ],
        education: [{ school: 'Universitas Contoh Nusantara', degree: 'S1', field: 'Sistem Informasi', years: '2019 -' }],
      }),
      model: 'tiruan',
    }),
  })
  await svc.importFromPdf(Buffer.from('%PDF-1.4 tiruan'))  // jalankan impor PDF tiruan
  const done = lines.map((l) => JSON.parse(l.replace('[linkedin-import] ', ''))).find((e) => e.event === 'import_done')  // ambil baris log import_done (JSON setelah awalan)
  assert.ok(done, 'ada baris import_done')  // baris itu harus ada
  assert.equal(done.dropReasons.experiences.not_grounded_company, 1)  // perusahaan karangan tercatat
  assert.equal(done.dropReasons.education.single_year_unclear, 1)  // pendidikan satu tahun tercatat
  // hanya kode dikenal dan angka; tidak ada teks bebas dari PDF
  for (const group of ['experiences', 'education', 'adjusted'] as const) {  // tiap kelompok alasan
    for (const [k, v] of Object.entries(done.dropReasons[group])) {  // tiap pasangan kode dan nilai
      assert.match(k, /^[a-z_]+$/)  // kode hanya huruf kecil dan garis bawah
      assert.equal(typeof v, 'number')  // nilai berupa angka
    }
  }
  const raw = lines.join('\n')  // gabungkan semua log menjadi satu teks
  assert.doesNotMatch(raw, /Rina Contoh|Contoh Labs|Universitas Contoh/)  // tidak ada nama atau institusi di log
})
