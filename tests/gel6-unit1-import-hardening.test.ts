// Tes unit: pengerasan fitur impor profil dari PDF (LinkedIn/CV): validasi unggahan, deteksi teks rusak, anggaran waktu, pembacaan IPK, dan nama file CV.
// Sumber yang diuji: services/linkedin-pdf.ts, services/linkedin-import.service.ts, services/linkedin-import.ts, services/resume-file.service.ts.
// Jenis: unit murni, tanpa jaringan dan tanpa database; AI dan OCR diganti fungsi palsu (stub). Jalan: `npx tsx --test tests/gel6-unit1-import-hardening.test.ts`.
// Konsep: stub = fungsi tiruan yang mengembalikan jawaban tetap, supaya tes cepat dan hasilnya pasti (padanan `Http::fake` / mock di Laravel).
import test from 'node:test'  // test(nama, fungsi) = satu kasus uji node:test (padanan satu method test di PHPUnit)
import assert from 'node:assert/strict'  // assert strict: tiap assert.* melempar error bila hasil tidak sama persis
import { assertPdfUpload, isGarbledPdfText, LinkedInImportError } from '../services/linkedin-pdf.js'  // assertPdfUpload = validasi buffer unggahan; isGarbledPdfText = deteksi teks PDF rusak; LinkedInImportError = error bertipe dengan kode
import { LinkedInImportService } from '../services/linkedin-import.service.js'  // service impor PDF; semua dependensinya (ekstraksi, OCR, LLM, jam) bisa disuntik lewat constructor
import { normalizeExtraction } from '../services/linkedin-import.js'  // normalizeExtraction: membersihkan keluaran AI (IPK, tahun, dll) menjadi bentuk baku
import { ownResumePath } from '../services/resume-file.service.js'  // ownResumePath: memastikan path CV di Storage milik user itu sendiri

// Perilaku: unggahan lebih dari 5 MB ditolak dengan saran mengompres, dan file yang bukan PDF tetap ditolak.
// Dicegah: file raksasa menghabiskan memori server, atau file non-PDF disamarkan sebagai PDF.
test('47.1 P3-2: assertPdfUpload menyertakan saran kompres saat ukuran > 5 MB dan tetap menolak non-PDF di offset 0', () => {
  // Buat buffer palsu: header PDF + 5 MB lebih 16 byte (sedikit di atas batas).
  const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(5 * 1024 * 1024 + 16)])
  // assert.throws: fungsi harus melempar error dan error-nya lolos pemeriksaan di argumen kedua.
  assert.throws(
    () => assertPdfUpload(big),  // fungsi yang diuji dipanggil dengan file terlalu besar
    (e: unknown) => e instanceof LinkedInImportError && e.code === 'file_too_large' && /Kompres/i.test(e.message)  // harapan: kode file_too_large dan pesan mengandung kata "Kompres" (saran bagi pengguna)
  )
  assert.throws(() => assertPdfUpload(Buffer.from('not a pdf')), (e: unknown) => e instanceof LinkedInImportError && e.code === 'not_pdf')  // teks biasa (bukan diawali %PDF) harus ditolak dengan kode not_pdf
})

// Perilaku: teks PDF yang rusak (font CID/ToUnicode salah) dikenali, lalu service otomatis pindah ke OCR.
// Dicegah: nama dan pengalaman kerja diisi sampah karakter bila ekstraksi teks PDF rusak.
test('48.1 BS-U1-03: isGarbledPdfText mendeteksi teks CIDFont/ToUnicode rusak dan memicu fallback OCR', async () => {
  const garbled = '\uFFFD\uE001\uE002\uFFFD!@#$%^&*()_+=[]{}'.repeat(10)  // teks rusak: karakter pengganti U+FFFD, karakter area privat, dan simbol acak, diulang 10 kali
  assert.equal(isGarbledPdfText([garbled]), true)  // harapan: teks rusak terdeteksi (true)
  assert.equal(isGarbledPdfText(['Budi Santoso Software Engineer Jakarta Pengalaman Kerja di PT Teknologi Nusantara sejak 2021 sampai sekarang']), false)  // harapan: teks normal berbahasa Indonesia tidak dianggap rusak (false)

  let ocrCalled = false  // penanda apakah OCR dipanggil
  // Service dengan semua dependensi dipalsukan.
  const svc = new LinkedInImportService({
    extractPages: async () => [garbled],  // ekstraksi teks PDF "berhasil" tetapi hasilnya teks rusak tadi
    ocrPages: async () => {  // stub OCR: dipanggil sebagai cadangan, mengembalikan teks bersih
      ocrCalled = true  // catat bahwa OCR benar-benar dipanggil
      return ['Budi Santoso\nSoftware Engineer\nJakarta, Indonesia\nExperience\nBackend Developer\nPT Teknologi Nusantara\nJan 2022 - Present']  // teks hasil OCR yang rapi (nama, jabatan, lokasi, pengalaman)
    },
    llm: async () => ({  // stub LLM: pura-pura jawaban model, bukan panggilan jaringan sungguhan
      model: 'fake',  // nama model palsu
      text: JSON.stringify({  // jawaban model berupa JSON string, seperti jawaban asli model
        profile: { full_name: 'Budi Santoso', current_title: 'Software Engineer', location: 'Jakarta, Indonesia' },  // data profil yang "dibaca" model dari teks OCR
        experiences: [],  // daftar kosong untuk bagian lain agar bentuk JSON tetap lengkap
        education: [],
        certifications: [],
        achievements: [],
        skills: [],
      }),
    }),
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-1.4\nbody'))  // jalankan impor dengan buffer PDF palsu (isi tidak dibaca karena ekstraksi di-stub)
  assert.equal(ocrCalled, true)  // harapan: OCR dipanggil karena teks asli rusak
  assert.equal(preview.profile.full_name, 'Budi Santoso')  // harapan: nama hasil impor berasal dari teks OCR
})

// Perilaku: bila waktu tersisa kurang dari 4 detik dari total anggaran, panggilan AI dilewati dan dipakai parser aturan sederhana.
// Dicegah: request impor menggantung terlalu lama karena AI dipanggil saat waktu hampir habis.
test('47.1 P2-7: totalBudgetMs terpadu melewati AI saat waktu tersisa < 4 detik dan tetap jatuh ke parser aturan', async () => {
  let llmCalled = false  // penanda apakah LLM dipanggil
  let t = 1_000  // jam palsu mulai di 1.000 ms
  // Service dengan jam terkontrol dan anggaran total 10 detik.
  const svc = new LinkedInImportService({
    clock: () => t,  // clock palsu: mengembalikan t, bisa dimajukan manual tanpa menunggu sungguhan
    totalBudgetMs: 10_000,  // anggaran total 10 detik
    extractPages: async () => {  // ekstraksi PDF palsu
      t += 8_000  // majukan jam 8 detik, seolah ekstraksi memakan waktu lama (sisa anggaran 2 detik)
      return ['Siti Aminah\nData Analyst\nBandung\nExperience\nData Analyst\nPT Data Raya\nJan 2023 - Dec 2024\nSkills\nSQL, Python']  // teks CV normal yang cukup untuk parser aturan
    },
    llm: async () => {  // stub LLM: bila terpanggil, penanda diubah
      llmCalled = true  // penanda terpanggil
      return { model: 'fake', text: '{}' }  // keluaran kosong '{}'
    },
  })
  const preview = await svc.importFromPdf(Buffer.from('%PDF-1.4\nbody'))  // jalankan impor
  assert.equal(llmCalled, false)  // harapan: LLM tidak dipanggil karena sisa waktu < 4 detik
  assert.ok(preview.warnings.some((w) => /aturan sederhana/i.test(w)))  // harapan: ada peringatan bahwa hasil dari "aturan sederhana" (bukan AI)
})

// Perilaku: IPK bulat dengan skala (4/4) dan nilai rapor SMA (88) terbaca sebagai angka beserta skala maksimalnya.
// Dicegah: IPK atau nilai rapor dibuang atau salah skala sehingga profil terlihat tidak lengkap.
test('47.1 Sup-2: readGpa menerima IPK bulat dengan skala (4/4) dan nilai rapor bulat (88)', () => {
  const source = 'Universitas Indonesia S1 Informatika 2020 - 2024 IPK 4/4 dan SMA Negeri 1 2017 - 2020 Nilai Rata-rata: 88'  // teks sumber CV: S1 dengan IPK 4/4 dan SMA dengan nilai rata-rata 88
  const out = normalizeExtraction(  // normalizeExtraction membersihkan data hasil AI dengan bantuan teks sumber
    {
      profile: {},  // bagian profil kosong
      experiences: [],
      education: [  // dua riwayat pendidikan hasil AI
        { institution: 'Universitas Indonesia', degree: 'S1', field: 'Informatika', start_year: 2020, end_year: 2024, gpa: '4/4' },  // S1 UI dengan IPK tertulis 4/4
        { institution: 'SMA Negeri 1', degree: 'SMA', start_year: 2017, end_year: 2020, gpa: 'Nilai Rata-rata: 88' },  // SMA dengan nilai rata-rata 88
      ],
      certifications: [],
      achievements: [],
      skills: [],
    },
    { sourceText: source, now: new Date('2026-11-26T00:00:00Z') }  // teks sumber dan tanggal 'sekarang' dibekukan agar hasil tidak berubah menurut waktu
  )
  assert.equal(out.education[0]?.gpa, 4)  // harapan: IPK S1 = 4
  assert.equal(out.education[0]?.max_gpa, 4)  // harapan: skala maksimal S1 = 4
  assert.equal(out.education[1]?.gpa, 88)  // harapan: nilai SMA = 88
  assert.equal(out.education[1]?.max_gpa, 100)  // harapan: skala maksimal nilai SMA = 100
})

// Perilaku: setelah OCR pun tidak ada isi yang berguna, pesan error tidak lagi menyuruh "ekspor ulang bukan hasil pindai".
// Dicegah: pengguna disuruh mengulang hal yang sudah dicoba (OCR sudah jalan) sehingga bingung.
test('47.1 Sup-4: pesan nothing_found pasca-OCR tidak menyarankan ulang ekspor LinkedIn non-pindai', async () => {
  // Service: ekstraksi teks gagal, OCR berhasil tetapi isinya tidak ada nama atau pengalaman.
  const svc = new LinkedInImportService({
    extractPages: async () => {  // stub ekstraksi: melempar error PDF tanpa teks
      throw new LinkedInImportError(422, 'pdf_no_text', 'no text')
    },
    ocrPages: async () => ['teks acak yang panjangnya cukup untuk melewati batas minimal delapan puluh karakter tanpa nama atau pengalaman kerja'],  // stub OCR: teks acak cukup panjang (lolos batas 80 karakter) tetapi tanpa data profil
    llm: async () => ({ model: 'fake', text: '{}' }),  // stub LLM: jawaban kosong '{}'
  })
  // assert.rejects: promise harus ditolak dengan error yang memenuhi syarat.
  await assert.rejects(
    () => svc.importFromPdf(Buffer.from('%PDF-1.4\nbody')),  // jalankan impor dengan PDF palsu
    (e: unknown) => e instanceof LinkedInImportError && e.code === 'nothing_found' && /OCR/i.test(e.message) && !/bukan hasil pindai/i.test(e.message)  // harapan: kode nothing_found, pesan menyebut OCR, dan tidak berisi saran "bukan hasil pindai"
  )
})

// Perilaku: nama file CV lama yang mengandung spasi dan tanda kurung diterima, tetapi path traversal dan ekstensi aneh ditolak.
// Dicegah: CV lama pengguna tidak bisa dibuka, atau penyerang membaca file orang lain lewat `../`.
test('47.1 Sup-5: ownResumePath menerima nama berkas CV lama berspasi dan tanda kurung sambil tetap menolak path traversal', () => {
  const u = 'user-123'  // id user contoh
  assert.equal(ownResumePath(`${u}/CV Budi (final).pdf`, u), `${u}/CV Budi (final).pdf`)  // harapan: path sah (folder user + nama file berspasi) dikembalikan apa adanya
  assert.equal(ownResumePath(`${u}/../CV Budi.pdf`, u), null)  // harapan: path dengan `../` (keluar folder) ditolak -> null
  assert.equal(ownResumePath(`${u}/sub/CV Budi.pdf`, u), null)  // harapan: path dengan subfolder tambahan ditolak -> null
  assert.equal(ownResumePath(`${u}/CV Budi.exe`, u), null)  // harapan: ekstensi bukan pdf/dokumen yang diizinkan ditolak -> null
})
