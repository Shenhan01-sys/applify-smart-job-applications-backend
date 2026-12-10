/**
 * services/approval-answers.service.ts: penyusun "kartu jawaban" di layar persetujuan (/approvals).
 *
 * PERAN FILE
 * Saat pengguna menekan "Lamar dengan AI", Applify membuat satu baris `approval_requests` berisi surat lamaran dan
 * sebuah kolom `answers` (jsonb): daftar kartu pertanyaan standar formulir lamaran (nama, email, telepon, kota,
 * negara, lama pengalaman, ekspektasi gaji, masa pemberitahuan, sponsor visa, LinkedIn, "Mengapa tertarik"). Tiap kartu
 * punya jawaban, skor keyakinan 0..1, penanda `needs_review` (perlu dicek pengguna), dan sumber jawaban
 * ('rule' | 'ai' | 'default' | 'profile' | 'user'). File ini yang membentuk kartu-kartu itu, menyegarkannya saat dibaca,
 * dan menandai angka lama pengalaman yang berbeda antara surat lamaran dan jawaban. Ini daftar pertanyaan STANDAR,
 * bukan isi formulir portal yang asli: formulir asli baru terbaca saat worker membukanya sesudah persetujuan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai langsung oleh api/routes/approval.ts (didaftarkan di api/index.ts dengan prefix `/api/approvals`):
 *   GET /pending dan GET /:id memanggil `refreshPendingApprovals`; POST / memanggil `sanitizeClientAnswers`,
 *   `prepareApprovalAnswers`, `experienceYearsFromAnswers`, `loadDeclaredYears`, `flagExperienceMismatch`, dan
 *   `coverLetterFromApplication`; PATCH /:id/cover-letter dan PATCH /:id/answers memanggil `recomputeExperienceFlag`.
 * - Dipakai service lain: services/approval-answer-edit.ts (`standardQuestions`, tipe `ApprovalAnswer`),
 *   services/approval-card-reasons.ts (`COUNTRY_QUESTION`, `mergeProfileIntoSettings`, `AnswersDb`), dan
 *   services/approval-regenerate.service.ts (`loadDeclaredYears`, `reflagExperienceMismatch`, dan helper pengalaman).
 * - File ini memanggil: services/form-autofill.service.ts (`fillField`, mesin aturan + AI untuk satu isian),
 *   services/profile-context.ts, services/claim-guards.ts, services/experience-years.ts, services/experience-figure.ts,
 *   services/applicant-fallbacks.ts, dan services/country-bound-questions.ts.
 * - Akses database lewat objek `db` yang disuntikkan pemanggil (tipe `AnswersDb`), bukan mengimpor klien Supabase
 *   sendiri. Worker (../worker) tidak mengimpor file ini; ia hanya menyebut namanya di komentar (worker/src/lib/ai.ts).
 *
 * ANALOGI LARAVEL
 * Mirip sebuah Service class yang dipanggil Controller (api/routes/approval.ts = Controller + routes). `AnswersDb`
 * mirip query builder yang di-inject lewat konstruktor. `refreshPendingApprovals` mirip accessor Eloquent yang
 * menghitung ulang atribut saat model dibaca, dengan tambahan menulis hasilnya kembali ke tabel.
 *
 * DAFTAR ISI
 * - confidenceLevel, CONFIDENCE_HIGH_ABOVE/LOW_BELOW: skor 0..1 menjadi 'high' | 'medium' | 'low'.
 * - standardQuestions / allStandardQuestions: daftar pertanyaan baku (dan penyaring kartu terikat negara).
 * - mergeProfileIntoSettings: menambal Pengaturan Otomasi yang kosong dengan data Profil dan riwayat kerja.
 * - buildApprovalAnswers + answerOne: menjalankan tiap pertanyaan dan menghitung keyakinan serta needs_review.
 * - flagExperienceMismatch, reflagExperienceMismatch, recomputeExperienceFlag: penanda angka pengalaman yang tidak konsisten.
 * - loadAchievementRows, loadEducationRows, loadWorkExperiences, loadDeclaredYears: pembacaan data pengguna dari DB.
 * - prepareApprovalAnswers: pintu masuk dari rute POST / (baca data, lalu buildApprovalAnswers).
 * - loadAnswerSources, refreshApprovalAnswers, refreshPendingApprovals: penyegaran kartu saat dibaca.
 * - sanitizeClientAnswers, coverLetterFromApplication: pembersih kiriman klien dan pengambil surat dari ai_applications.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa kartu dihitung ulang saat dibaca, bukan hanya disimpan sekali? Karena kartu disimpan saat persetujuan
 *    dibuat; pengguna yang melengkapi Profil sesudahnya akan melihat kartu "(kosong)" tanpa jalan keluar. Penyegaran
 *    menghitung ulang kartu berbasis pengaturan dari data TERBARU (refreshApprovalAnswers).
 * 2. Apakah membaca persetujuan memanggil AI? Tidak. Saat penyegaran `use_ai` dipaksa false, jadi hanya aturan tetap
 *    yang jalan; kartu AI ("Mengapa tertarik") tidak disentuh.
 * 3. Kapan sebuah kartu ditandai `needs_review`? Bila filler menyuruh cek, atau keyakinan bukan 'high' (<= 0,8), atau
 *    jawaban kosong, atau sumbernya bukan 'rule'/'profile' (lihat akhir `answerOne`).
 * 4. Kenapa gagal membaca data tidak membuat pengajuan persetujuan gagal? Semua fungsi baca (`prepareApprovalAnswers`,
 *    `loadWorkExperiences`, dll.) menelan galat dan mengembalikan kosong/null, karena kartu ini hanya fitur bantu:
 *    lamaran tidak boleh tertahan olehnya.
 */
// Dari form-autofill.service.ts: `formAutofillService` (objek bersama yang punya `fillField`), `noticePeriodDays` dan
// `positiveSettingNumber` (pembaca angka dari kolom pengaturan), serta tipe `FillResult`, `FormContext`, `FormField`.
// Awalan `type` pada anggota (inline type import) berarti hanya dipakai untuk pemeriksaan tipe dan dihapus saat kompilasi.
import {
  formAutofillService,  // layanan pengisi formulir berbasis aturan lalu AI (services/form-autofill.service.ts)
  noticePeriodDays,  // ubah nilai masa pemberitahuan jadi jumlah hari (null bila belum diisi)
  positiveSettingNumber,  // ubah nilai pengaturan jadi angka positif (null bila tidak positif)
  type FillResult,  // tipe hasil pengisian satu isian
  type FormContext,  // tipe konteks pengisian (pengaturan, profil, lowongan)
  type FormField,  // tipe satu isian formulir
} from './form-autofill.service.js'
// Mengubah baris tabel `achievements` menjadi daftar teks konteks untuk prompt AI.
import { buildAchievementLines } from './profile-context.js'  // pengubah baris `achievements` jadi baris teks untuk prompt AI
// claim-guards.ts: `buildClaimFacts` mengumpulkan fakta (bahasa, IPK, tahun penghargaan, pengalaman) yang dipakai
// penjaga klaim; `educationPromptLines` membuat baris pendidikan untuk prompt; `withCanonicalAchievementYears`
// mengoreksi tahun penghargaan. `ClaimFacts` hanyalah tipe.
import { buildClaimFacts, educationPromptLines, withCanonicalAchievementYears, type ClaimFacts } from './claim-guards.js'  // penjaga klaim: fakta resmi, baris pendidikan untuk prompt, koreksi tahun penghargaan, tipe `ClaimFacts`
// Menghitung total tahun pengalaman dari tanggal riwayat kerja (periode yang tumpang tindih digabung).
import { deriveExperienceYears } from './experience-years.js'  // hitung total tahun pengalaman dari tanggal riwayat kerja
// experience-figure.ts: pengurai angka pengalaman (`parseDeclaredYears`, `resolveDeclaredYears`) dan pencari klaim
// durasi di teks bebas (`findExperienceMismatches`) beserta pembuat catatan peringatannya (`experienceMismatchNote`).
import { experienceMismatchNote, findExperienceMismatches, parseDeclaredYears, resolveDeclaredYears } from './experience-figure.js'  // pengurai dan pencari angka pengalaman di teks bebas, plus pembuat catatan peringatan
// applicant-fallbacks.ts: aturan cadangan tanpa jaringan: kota dan negara diturunkan dari teks lokasi, serta
// pendeteksi nilai bawaan "No" pada sponsor visa (`isUnconfirmedVisaDefault`).
import {
  UNCONFIRMED_DEFAULT_CONFIDENCE,  // batas keyakinan jawaban cadangan yang belum terkonfirmasi
  cityFromLocation,  // turunkan kota dari teks lokasi
  countryFromLocation,  // turunkan negara dari teks lokasi
  isUnconfirmedVisaDefault,  // deteksi nilai bawaan "No" pada sponsor visa yang belum dikonfirmasi
} from './applicant-fallbacks.js'
// country-bound-questions.ts: teks kartu visa, dan `explainCountryBound` yang memutuskan apakah pertanyaan visa
// relevan untuk lowongan tertentu. `JobFacts` adalah tipe (lokasi + deskripsi lowongan).
import { VISA_SPONSORSHIP_QUESTION, explainCountryBound, type JobFacts } from './country-bound-questions.js'  // teks kartu visa, penentu relevansi visa untuk lowongan, dan tipe fakta lowongan

/**
 * Kunci kolom pengaturan yang angkanya harus POSITIF supaya dianggap sudah diisi. `Set` dipilih karena pengecekan
 * keanggotaan `.has(key)` cepat. Gaji bernilai 0 dianggap kosong karena UI lama menyimpan 0 untuk kolom kosong.
 * Kalau diubah: menambah kunci di sini membuat kolom itu ikut dianggap kosong saat bernilai 0 (kartunya jadi
 * "belum ada data"); menghapus `desired_salary` membuat gaji 0 dianggap jawaban sah.
 */
/** Kolom numerik Pengaturan Otomasi yang nilainya harus positif agar dianggap sudah diisi. */
// STATUS UAT-051: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
// notice_period tidak lagi di sini: 0 yang tersimpan berarti bisa mulai langsung (noticePeriodDays), bukan "belum diisi".
const POSITIVE_NUMBER_REQUIRES = new Set(['desired_salary', 'current_ctc'])  // himpunan kolom angka yang harus positif agar dianggap terisi

/**
 * Apakah kolom numerik `key` pada pengaturan masih "belum diisi"?
 *
 * Parameter: `key` = nama kolom `user_automation_settings`; `value` = isinya apa adanya dari DB (bisa string/number/null).
 * Nilai kembali: true bila belum diisi.
 * Langkah kerja:
 * 1. `notice_period`: belum diisi bila `noticePeriodDays(value)` bernilai null (angka 0 = "bisa mulai langsung" adalah jawaban sah).
 * 2. Kolom di `POSITIVE_NUMBER_REQUIRES` (gaji): belum diisi bila bukan angka positif (`positiveSettingNumber` null).
 * 3. Kolom lain: selalu false (tidak dicek di sini; pengecekan kosong ditangani `isBlank`).
 * Kalau diubah: bila cabang `notice_period` dibuang, masa pemberitahuan 0 diperlakukan seperti gaji 0 dan jawaban sahnya hilang.
 */
/** Kolom numerik Pengaturan Otomasi yang belum diisi: gaji 0 atau kosong, masa pemberitahuan kosong (0 adalah jawaban sah). */
function isUnsetNumber(key: string, value: unknown): boolean {
  if (key === 'notice_period') return noticePeriodDays(value) === null  // masa pemberitahuan: belum diisi bila tidak terbaca sebagai hari
  return POSITIVE_NUMBER_REQUIRES.has(key) && positiveSettingNumber(value) === null  // gaji dan CTC: belum diisi bila bukan angka positif
}

// Catatan: blok JSDoc di bawah ini menjelaskan alur penyusunan jawaban (buildApprovalAnswers dan sumber
// `source`-nya), tetapi letaknya terpisah dari fungsi itu (fungsinya ada lebih bawah, dekat baris pengaturan
// batas waktu AI). Ini sisa penataan ulang kode; isinya tetap benar sebagai gambaran umum.
/**
 * Jawaban formulir standar yang disiapkan agen untuk satu lamaran, lengkap dengan skor keyakinan, supaya
 * layar persetujuan bisa menandai yang perlu dicek pengguna. Nilainya berasal dari
 * FormAutofillService.fillField, jalur pengisian yang sama dengan POST /api/ai/fill-form:
 *   - source 'rule'    : dicocokkan dengan aturan tetap dari Pengaturan Otomasi (keyakinan 0,7 sampai 0,99)
 *   - source 'ai'      : ditulis AI (keyakinan 0,75), selalu ditandai untuk dicek
 *   - source 'default' : tidak ada data atau AI gagal (keyakinan 0,3), wajib dicek
 *
 * Ini daftar pertanyaan standar, bukan isi formulir portal yang sebenarnya: formulir hanya terbaca saat
 * worker membukanya, setelah persetujuan. Pengisian nyata tetap dilakukan worker (worker/src/lib/ai.ts).
 */

/**
 * Asal sebuah jawaban kartu.
 * `FillResult['source']` = indexed access type: mengambil tipe properti `source` milik `FillResult`, yaitu
 * 'rule' | 'ai' | 'default'. Lalu ditambah dua nilai milik file ini: 'profile' (jawaban aturan yang datanya berasal dari
 * tabel Profil) dan 'user' (jawaban yang disunting pengguna sendiri). `|` = union (salah satu dari nilai itu).
 * Kalau diubah: nilai baru di union harus ikut ditangani di `answerOne`, `clearNote`, dan frontend yang menampilkan label sumber.
 */
// STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
// 'user': jawaban yang ditulis atau disunting pengguna sendiri di kartu persetujuan (services/approval-answer-edit.ts).
export type AnswerSource = FillResult['source'] | 'profile' | 'user'  // sumber jawaban: sumber hasil pengisian, atau 'profile' atau 'user'
/**
 * Tiga tingkat keyakinan untuk tampilan. Dihitung dari angka 0..1 oleh `confidenceLevel`.
 */
export type ConfidenceLevel = 'high' | 'medium' | 'low'  // tingkat keyakinan untuk tampilan

/**
 * Satu kartu jawaban (satu elemen array di kolom jsonb `approval_requests.answers`).
 * Isi tiap properti:
 * - question: teks pertanyaan yang dilihat pengguna (juga dipakai sebagai kunci pencocok kartu saat penyegaran).
 * - answer: jawaban dalam bentuk teks; string kosong berarti belum ada jawaban.
 * - confidence: skor 0..1.
 * - needs_review: true bila pengguna sebaiknya memeriksa kartu ini sebelum menyetujui.
 * - source: asal jawaban (lihat AnswerSource).
 * - note: catatan peringatan opsional (misalnya angka pengalaman tidak sama dengan profil). `?` = boleh tidak ada.
 * - reason: alasan kartu terikat negara, hanya dihitung saat dibaca (approval-card-reasons.ts), tidak disimpan di DB.
 * Kalau diubah: menambah properti baru di sini otomatis ikut tersimpan di jsonb, tetapi `sanitizeClientAnswers`
 * membuangnya dari kiriman klien kecuali ditambahkan juga di sana.
 */
export interface ApprovalAnswer {
  question: string  // teks pertanyaan kartu
  answer: string  // jawaban (teks)
  /** 0..1 */
  confidence: number
  needs_review: boolean  // perlu ditinjau pengguna
  source: AnswerSource  // asal jawaban
  /** Catatan untuk pengguna di kartu persetujuan (mis. angka pengalaman yang berbeda dari profil). Hanya diisi server. */
  note?: string
  /**
   * Alasan kartu pribadi yang terikat negara (sponsor visa) ditanyakan untuk lowongan ini (UAT-049). Tidak disimpan di
   * approval_requests.answers: dihitung saat dibaca (explainCountryBoundCards), karena penyegaran kartu saat dibaca
   * membangun ulang kartu berbasis pengaturan tanpa kolom ini. Hanya diisi server.
   */
  reason?: string
}

/**
 * Ambang batas skor. Hanya nilai DI ATAS 0,8 yang 'high' dan hanya nilai DI BAWAH 0,5 yang 'low'; tepat 0,8 dan tepat 0,5
 * jatuh ke 'medium'. Kalau diubah: menaikkan CONFIDENCE_HIGH_ABOVE membuat lebih banyak kartu ditandai perlu dicek,
 * karena `answerOne` memakai `confidenceLevel(...) !== 'high'` sebagai salah satu syarat needs_review.
 */
/** Batas tampilan: di atas 0,8 tinggi; 0,5 sampai 0,8 sedang; di bawah 0,5 rendah. */
export const CONFIDENCE_HIGH_ABOVE = 0.8  // di atas 0,8 = tinggi
export const CONFIDENCE_LOW_BELOW = 0.5  // di bawah 0,5 = rendah

/**
 * Mengubah skor keyakinan menjadi tingkat tampilan.
 * Parameter: `confidence` = angka (diharapkan 0..1). Nilai kembali: 'high' | 'medium' | 'low'.
 * Langkah kerja:
 * 1. `!(confidence >= 0)` benar untuk NaN, undefined, null-menjadi-NaN, dan angka negatif, karena perbandingan dengan NaN
 *    selalu false. Hasilnya 'low' (cara aman menangani nilai rusak).
 * 2. Di atas 0,8 'high'; di bawah 0,5 'low'; sisanya 'medium'.
 * Kalau diubah: bila baris pertama dibuang, NaN lolos ke bawah dan jatuh ke 'medium' (menyesatkan, seharusnya 'low').
 */
export function confidenceLevel(confidence: number): ConfidenceLevel {
  if (!(confidence >= 0)) return 'low'  // bukan angka atau negatif: rendah
  if (confidence > CONFIDENCE_HIGH_ABOVE) return 'high'  // di atas 0,8: tinggi
  if (confidence < CONFIDENCE_LOW_BELOW) return 'low'  // di bawah 0,5: rendah
  return 'medium'  // sisanya: sedang
}

/**
 * Satu pertanyaan baku sebelum dijawab (bahan baku sebuah kartu).
 * - display: teks yang ditampilkan ke pengguna dan menjadi `question` pada kartu.
 * - field: bentuk isian yang dikirim ke `fillField` (label bahasa Inggris, supaya cocok dengan aturan kata kunci di
 *   form-autofill.service.ts). `FormField` berisi type ('text' | 'radio' | 'textarea', ...), label, dan options.
 * - requires: nama kolom `user_automation_settings` yang harus terisi; bila kosong, kartu dibuat kosong dan ditandai.
 *   Nilai khusus 'email' berarti email akun (bukan kolom pengaturan). Pertanyaan tanpa `requires` (alasan tertarik)
 *   dijawab AI.
 * - countryBound: tanda kartu yang hanya ditanyakan bila relevan untuk negara lowongan dan pelamar.
 */
interface StandardQuestion {
  /** teks yang dilihat pengguna */
  display: string
  field: FormField  // isian untuk `fillField` (label Inggris)
  /** kunci user_automation_settings yang harus terisi ('email' = email akun); bila kosong jawaban ditandai belum ada data */
  requires?: string
  /** Fakta pribadi yang terikat negara (sponsor visa): kartunya hanya dibuat bila relevan untuk lowongan ini (UAT-049). */
  countryBound?: true
}  // akhir deklarasi

/**
 * Teks pertanyaan pengalaman. Dipakai sebagai kunci: `experienceYearsFromAnswers` mencari kartu dengan teks persis ini.
 * Kalau diubah: teks kartu lama yang tersimpan di DB tidak lagi cocok, sehingga angka pengalaman tidak ditemukan.
 */
/** Pertanyaan baku yang jawabannya menjadi satu angka lama pengalaman bagi semua teks lamaran (BL-017). */
export const EXPERIENCE_QUESTION = 'Total pengalaman kerja (tahun)'  // teks kartu pengalaman (dipakai sebagai kunci pencarian kartu)

/**
 * Teks pertanyaan negara. Dipakai approval-card-reasons.ts untuk membaca negara pelamar dari kartu.
 */
/** Teks kartu negara pelamar. Alasan kartu terikat negara memakai jawabannya (approval-card-reasons.ts). */
export const COUNTRY_QUESTION = 'Negara'  // teks kartu negara (dipakai approval-card-reasons.ts)

/**
 * Konteks yang dibutuhkan untuk memutuskan kartu terikat negara: fakta lowongan (lokasi + deskripsi) dan negara pelamar.
 */
/** Lowongan dan pelamar yang menentukan kartu terikat negara mana yang ikut (UAT-049). */
export interface CountryBoundContext {
  job: JobFacts  // fakta lowongan: lokasi dan deskripsi
  /** Negara pelamar (Pengaturan Otomasi, atau diturunkan dari lokasi Profil lewat mergeProfileIntoSettings). */
  applicantCountry: unknown  // negara pelamar
}

/**
 * Daftar pertanyaan baku, dengan opsi menyaring kartu terikat negara.
 * Parameter: `company` = nama perusahaan (masuk ke teks "Mengapa tertarik..."); `ctx` = konteks negara (opsional).
 * Nilai kembali: array StandardQuestion.
 * Langkah kerja:
 * 1. Ambil semua pertanyaan (`allStandardQuestions`).
 * 2. Tanpa `ctx` (jalur penyegaran): kembalikan semuanya.
 * 3. Dengan `ctx` (pembuatan persetujuan): tanya `explainCountryBound` apakah kartu terikat negara relevan. Bila ya
 *    kembalikan semuanya; bila tidak, buang kartu yang `countryBound` (contoh: sponsor visa).
 * Kalau diubah: bila penyaringan dibuang, semua pelamar ditanya "Butuh sponsor visa?" bahkan untuk lowongan lokal.
 * Bila penyaringan juga dipasang di jalur penyegaran, penyegaran bisa menghilangkan kartu yang sudah tersimpan.
 */
// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts, tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * Daftar kartu standar. Tanpa `ctx` semua kartu dikembalikan: dipakai penyegaran kartu tersimpan
 * (refreshApprovalAnswers), yang hanya menghitung ulang kartu yang sudah ada dan tidak pernah menambah kartu. Dengan
 * `ctx` (pembuatan persetujuan) kartu terikat negara yang tidak relevan untuk lowongan ini dibuang (UAT-049): pelamar
 * Indonesia pada lowongan Indonesia tidak ditanya "Butuh sponsor visa?" tanpa sebab.
 */
export function standardQuestions(company: string, ctx?: CountryBoundContext): StandardQuestion[] {
  const all = allStandardQuestions(company)  // daftar lengkap pertanyaan baku
  if (!ctx) return all  // tanpa konteks: kembalikan semuanya
  const bound = explainCountryBound(ctx.job, ctx.applicantCountry)  // tentukan apakah pertanyaan terikat negara relevan untuk lowongan ini
  return bound.relevant ? all : all.filter((q) => !q.countryBound)  // relevan: semua kartu; tidak: buang kartu terikat negara
}

/**
 * Daftar tetap 11 pertanyaan baku. Urutan di sini = urutan kartu di layar persetujuan.
 * Padanan Laravel: seperti array konfigurasi/seeder pertanyaan. Fungsi (bukan konstanta) karena satu teks bergantung
 * pada nama perusahaan.
 * Kalau diubah: urutan, `display`, atau `requires` yang berubah memengaruhi kartu baru dan pencocokan kartu lama
 * saat penyegaran (pencocokan memakai teks `display`).
 */
function allStandardQuestions(company: string): StandardQuestion[] {
  return [  // 11 pertanyaan baku, urutan sama dengan urutan kartu di layar
    // Tiap elemen: display = teks kartu, field = isian untuk fillField (label Inggris), requires = kolom pengaturan sumbernya.
    // Kartu nama lengkap hanya mensyaratkan `first_name` terisi (kolom `last_name` tidak dicek di sini).
    { display: 'Nama lengkap', field: { type: 'text', label: 'Full name' }, requires: 'first_name' },
    { display: 'Email', field: { type: 'text', label: 'Email' }, requires: 'email' },  // email akun
    { display: 'Nomor telepon', field: { type: 'text', label: 'Phone number' }, requires: 'phone_number' },  // nomor telepon
    { display: 'Kota domisili', field: { type: 'text', label: 'Current city' }, requires: 'current_city' },  // kota domisili
    { display: COUNTRY_QUESTION, field: { type: 'text', label: 'Country' }, requires: 'country' },  // negara
    // Tahun pengalaman bertipe 'text' (bukan angka) karena jawaban akhirnya teks yang bisa disunting pengguna.
    {
      display: EXPERIENCE_QUESTION,  // teks kartu pengalaman
      field: { type: 'text', label: 'Total years of experience' },  // isian tipe text
      requires: 'years_of_experience',  // kolom pengaturan sumbernya
    },
    { display: 'Ekspektasi gaji', field: { type: 'text', label: 'Expected salary' }, requires: 'desired_salary' },  // gaji yang diharapkan
    {
      display: 'Masa pemberitahuan (notice period)',  // teks kartu notice period
      field: { type: 'text', label: 'Notice period' },  // isian tipe text
      requires: 'notice_period',  // kolom pengaturan sumbernya
    },
    // Kartu sponsor visa: radio dengan pilihan Yes/No, ditandai `countryBound` sehingga hanya dibuat bila relevan.
    {
      display: VISA_SPONSORSHIP_QUESTION,  // teks kartu sponsor visa
      field: { type: 'radio', label: 'Do you require visa sponsorship?', options: ['Yes', 'No'] },  // isian radio dengan pilihan Yes dan No
      requires: 'require_visa',  // kolom pengaturan sumbernya
      countryBound: true,  // ditandai terikat negara (hanya bila relevan)
    },
    { display: 'Profil LinkedIn', field: { type: 'text', label: 'LinkedIn profile URL' }, requires: 'linkedin_url' },  // profil LinkedIn
    // Kartu satu-satunya tanpa `requires`: jawabannya dibuat AI (textarea), bukan aturan tetap.
    {
      // Nama perusahaan sengaja tidak masuk label: label dicocokkan dengan aturan kata kunci, dan nama
      // seperti "GoPay" atau "Real Estate" akan memicu aturan gaji atau provinsi. Perusahaan ada di prompt AI
      // lewat deskripsi lowongan.
      display: `Mengapa tertarik pada posisi ini di ${company || 'perusahaan ini'}?`,
      field: { type: 'textarea', label: 'Why are you interested in this role?' },  // isian textarea; jawabannya dibuat AI
    },
  ]
}

/**
 * Mengubah nilai hasil `fillField` menjadi teks tampil.
 * Nilai bisa berupa string, daftar string, atau boolean. Daftar digabung dengan koma, boolean menjadi "Ya"/"Tidak",
 * null/undefined menjadi string kosong, sisanya `String(v)`.
 * Kalau diubah: pemetaan boolean menentukan teks jawaban pilihan ya/tidak di kartu.
 */
const asText = (v: FillResult['value']): string => {
  if (Array.isArray(v)) return v.join(', ')  // larik: gabung dengan koma
  if (typeof v === 'boolean') return v ? 'Ya' : 'Tidak'  // boolean: "Ya" atau "Tidak"
  return v == null ? '' : String(v)  // null atau undefined: kosong; selain itu ubah ke teks
}

/**
 * Tipe fungsi "pengisi jawaban": menerima satu isian dan konteks, mengembalikan Promise<FillResult>. Bawaannya
 * `formAutofillService.fillField`; tes memasukkan pengisi palsu supaya tidak memanggil AI sungguhan (dependency injection).
 */
export type Filler = (field: FormField, ctx: FormContext) => Promise<FillResult>

/**
 * Masukan untuk `buildApprovalAnswers`:
 * - settings: baris `user_automation_settings`. `Record<string, any>` = objek dengan kunci string bebas.
 * - profile: email akun, daftar keterampilan, baris penghargaan, fakta penjaga klaim, dan baris pendidikan untuk prompt AI.
 * - job: judul, perusahaan, deskripsi, lokasi lowongan.
 * - profileRow: baris tabel `profiles` (menambal kolom pengaturan yang kosong).
 * - workExperiences: baris `work_experiences` untuk menghitung tahun pengalaman.
 * - now: hanya diisi tes (waktu palsu untuk menghitung peran yang masih berjalan).
 */
export interface AnswerInput {
  settings: Record<string, any>  // baris pengaturan otomasi pengguna
  /** `achievements`: baris penghargaan dan publikasi (buildAchievementLines). Hanya dipakai untuk jawaban AI teks panjang. */
  profile: {
    email?: string | null  // email akun
    skills?: string[]  // daftar nama skill
    achievements?: string[]  // baris penghargaan untuk prompt AI
    /** Bahasa dengan tingkat, IPK, dan tahun penghargaan (claim-guards.ts), untuk penjaga klaim jawaban AI teks panjang. */
    claimFacts?: ClaimFacts
    /** Baris pendidikan untuk prompt jawaban AI (memuat IPK dan status studi). */
    educationLines?: string[]
  }  // akhir bagian profil
  job: { title: string; company: string; description: string; location?: string | null }  // data lowongan: judul, perusahaan, deskripsi, lokasi
  /** Baris `profiles` pengguna. Dipakai hanya untuk kolom Pengaturan Otomasi yang kosong. */
  profileRow?: Record<string, any> | null
  /** Baris `work_experiences` (start_date, end_date, is_current). Dasar tahun pengalaman bila kolom lain kosong atau 0. */
  workExperiences?: Array<Record<string, any>> | null
  /** Jam yang dipakai menghitung peran yang masih berjalan. Hanya tes yang mengisi ini. */
  now?: Date
}  // akhir masukan

/**
 * Batas atas keyakinan bila jawaban aturan berasal dari Profil (bukan dari Pengaturan Otomasi yang diketik pengguna).
 * `Record<string, number>` = objek kunci string, nilai angka. Kunci yang tidak ada memakai 0,85 (lihat `answerOne`).
 * Kalau diubah: menurunkan angka di bawah 0,8 membuat kartu jawaban profil selalu ditandai "perlu dicek".
 */
/** Keyakinan jawaban yang diambil dari Profil. Kota diturunkan dari teks lokasi bebas, jadi hanya "sedang". */
const PROFILE_CONFIDENCE: Record<string, number> = {
  first_name: 0.85,  // nama depan dari profil: maksimal 0,85
  phone_number: 0.85,  // nomor telepon dari profil: maksimal 0,85
  linkedin_url: 0.85,  // URL LinkedIn dari profil: maksimal 0,85
  years_of_experience: 0.85,  // tahun pengalaman dari profil: maksimal 0,85
  current_city: 0.75,  // kota dari lokasi profil: maksimal 0,75
  // Negara diturunkan dari teks lokasi (nama negara, atau provinsi/kota Indonesia yang dikenal), bukan diketik pengguna: "sedang".
  country: 0.7,  // negara diturunkan dari teks lokasi: maksimal 0,7 (sedang)
}

/**
 * Batas atas keyakinan bila tahun pengalaman dihitung dari riwayat kerja (bukan diketik). Selalu 'medium'.
 */
/** Tahun pengalaman yang dihitung dari tanggal riwayat kerja: hasil hitungan, jadi selalu "sedang" dan dicek pengguna. */
export const DERIVED_YEARS_CONFIDENCE = 0.7  // tahun pengalaman hasil hitungan riwayat kerja: maksimal 0,7
/**
 * Batas atas keyakinan bila jawaban 0 tahun padahal ada riwayat kerja (kemungkinan besar salah). 0,4 = 'low'.
 */
/** Tahun pengalaman 0 padahal profil punya riwayat kerja: hampir pasti salah, jadi "rendah". */
export const CONTRADICTED_YEARS_CONFIDENCE = 0.4  // jawaban 0 tahun padahal ada riwayat kerja: maksimal 0,4 (rendah)

/**
 * Helper kecil: ambil string yang dirapikan (trim) bila nilainya string; selain itu string kosong. Dipakai agar
 * nilai profil yang null/angka tidak membuat `.trim()` meledak.
 */
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')  // ambil teks dipangkas bila string; selain itu kosong

/**
 * Menambal Pengaturan Otomasi yang kosong dengan data Profil dan riwayat kerja. Pengaturan yang sudah diisi selalu menang.
 *
 * Parameter: `settings` = baris user_automation_settings (boleh null); `profileRow` = baris profiles (boleh null);
 * `workExperiences` = baris work_experiences (opsional); `now` = jam acuan (bawaan: sekarang, `new Date()`).
 * Nilai kembali: `{ settings, fromProfile, derived }`
 * - settings: salinan pengaturan yang sudah ditambal (objek asli tidak diubah).
 * - fromProfile: himpunan kunci yang nilainya diambil dari Profil/riwayat kerja (dipakai `answerOne` untuk source 'profile').
 * - derived: himpunan kunci yang nilainya dihitung (hanya `years_of_experience` bila dari riwayat kerja).
 * Langkah kerja:
 * 1. Salin pengaturan.
 * 2. Tahun pengalaman kosong atau 0? Isi dari `profiles.experience_years` bila > 0; kalau tidak, hitung dari riwayat
 *    kerja (utamakan peran non-magang; bila tidak ada, termasuk magang).
 * 3. Bila tidak ada baris profil, selesai.
 * 4. Isi kolom kosong dari profil: nama (kata pertama = nama depan, sisanya nama belakang), telepon, LinkedIn, website,
 *    kota, negara.
 * Efek samping: tidak ada (murni, tidak membaca DB).
 * Kalau diubah: urutan sumber tahun pengalaman harus sama dengan resolveDeclaredYears di experience-figure.ts, jika tidak
 * kartu dan surat lamaran bisa menyebut angka berbeda (tests/experience-figure.test.ts menjaganya).
 */
/**
 * Lengkapi Pengaturan Otomasi dengan data Profil (`profiles`) untuk kolom yang kosong. Kolom yang sudah
 * diisi di Pengaturan Otomasi selalu menang. Mengembalikan pengaturan gabungan dan kunci yang berasal dari Profil.
 *   full_name -> first_name + last_name (kata pertama = nama depan, sisanya = nama belakang)
 *   phone -> phone_number, linkedin_url -> linkedin_url, portfolio_url -> website
 *   location -> current_city (bagian sebelum koma pertama; "Yogyakarta, Indonesia" -> "Yogyakarta"; lokasi yang hanya
 *   berisi nama negara tidak menjadi kota)
 *   location -> country, bila bagian terakhirnya nama negara yang dikenal ("Yogyakarta, Indonesia" -> "Indonesia"),
 *   atau bila tidak ada nama negara dan salah satu bagiannya provinsi atau kota Indonesia yang dikenal ("Daerah
 *   Istimewa Yogyakarta" -> "Indonesia"). Kota atau provinsi lain tidak ditebak menjadi negara (applicant-fallbacks.ts)
 *   experience_years -> years_of_experience, hanya bila > 0 (0 adalah nilai bawaan kolom, bukan jawaban pengguna)
 *   tahun pengalaman kosong atau 0 di keduanya -> dihitung dari work_experiences (periode digabung, peran berjalan
 *   sampai hari ini, dibulatkan ke bawah). Kuncinya masuk `derived`; jawabannya diberi keyakinan sedang.
 *
 * Nilai "0" di Pengaturan Otomasi diperlakukan sebagai belum diisi, sama seperti 0 di profil: itu nilai bawaan,
 * dan menjawab 0 tahun dengan yakin padahal ada riwayat kerja menyesatkan (uji klik produksi 20 November 2026).
 */
export function mergeProfileIntoSettings(
  settings: Record<string, any> | null | undefined,  // pengaturan otomasi pengguna (bisa null)
  profileRow: Record<string, any> | null | undefined,  // baris `profiles` pengguna (bisa null)
  workExperiences?: Array<Record<string, any>> | null,  // baris `work_experiences` untuk menghitung tahun pengalaman (opsional)
  now: Date = new Date()  // jam patokan (bawaan sekarang)
): { settings: Record<string, any>; fromProfile: Set<string>; derived: Set<string> } {  // hasil: pengaturan gabungan, kunci yang diisi dari profil, kunci yang diturunkan
  // `{ ...(settings ?? {}) }`: spread = menyalin semua properti ke objek baru; `?? {}` memakai objek kosong bila settings
  // null/undefined. Dengan salinan, objek pengaturan asli pemanggil tidak ikut berubah.
  const merged: Record<string, any> = { ...(settings ?? {}) }  // salinan pengaturan; pengaturan asli tidak berubah
  const fromProfile = new Set<string>()  // kunci yang diisi dari profil
  const derived = new Set<string>()  // kunci hasil turunan (bukan diketik pengguna)
  // `?.` (optional chaining) = aman bila profileRow null. `Number(...)` pada undefined menghasilkan NaN, pada null 0;
  // keduanya nanti disaring oleh `Number.isFinite(...) && > 0`.
  // `yearsUnset`: true bila kolom kosong, ATAU berisi 0 (nilai bawaan kolom, bukan jawaban pengguna).
  const yearsFromProfile = Number(profileRow?.experience_years)  // tahun pengalaman dari kolom profil
  const yearsUnset = isBlank(merged.years_of_experience) || Number(String(merged.years_of_experience).trim()) === 0  // belum diisi bila kosong atau 0
  // Tiga sumber tahun pengalaman, berurutan: (1) Pengaturan Otomasi bila > 0, (2) profiles.experience_years bila > 0,
  // (3) hitungan dari riwayat kerja. Blok di bawah menjalankan (2) lalu (3) hanya bila (1) kosong.
  // BL-017: urutan ini (Pengaturan Otomasi positif, lalu profiles.experience_years, lalu hitungan riwayat kerja) sama dengan
  // resolveDeclaredYears di experience-figure.ts, fungsi yang dipakai surat lamaran; tests/experience-figure.test.ts mengunci kesamaannya.
  if (yearsUnset) {  // hanya bila tahun pengalaman belum diisi pengguna
    if (Number.isFinite(yearsFromProfile) && yearsFromProfile > 0) {  // kolom profil berisi angka positif
      merged.years_of_experience = String(yearsFromProfile)  // pakai angka profil
      fromProfile.add('years_of_experience')  // catat sumbernya profil
    } else {  // selain itu hitung dari riwayat kerja
      // `deriveExperienceYears` menggabungkan periode kerja yang tumpang tindih lalu membulatkan ke bawah ke tahun.
      // Opsi `excludeInternships` membuang magang; `conservativeYearOnly` bersikap hati-hati untuk baris yang hanya punya tahun.
      // Hasilnya objek `{ months, years, used, skipped }` atau null.
      const nonIntern = deriveExperienceYears(workExperiences, now, { excludeInternships: true, conservativeYearOnly: true })  // hitung tanpa magang dan dengan hati-hati untuk baris tahun saja
      // Pakai hitungan non-magang bila ada minimal satu baris terpakai (`used > 0`); jika tidak, hitung ulang termasuk magang.
      const d = nonIntern && nonIntern.used > 0 ? nonIntern : deriveExperienceYears(workExperiences, now, { conservativeYearOnly: true })  // pakai hasil non-magang bila ada baris terpakai; kalau tidak hitung ulang termasuk magang
      // Hanya diisi bila hasil lebih dari 0 tahun. Kuncinya masuk `fromProfile` DAN `derived` (jawabannya nanti dibatasi 0,7).
      if (d && d.years > 0) {
        merged.years_of_experience = String(d.years)  // isi tahun pengalaman
        fromProfile.add('years_of_experience')  // catat sumbernya profil
        derived.add('years_of_experience')  // catat sebagai hasil turunan
      }
    }
  }
  // Tanpa baris profil tidak ada yang bisa ditambal lagi; kembalikan hasil sejauh ini.
  if (!profileRow) return { settings: merged, fromProfile, derived }  // tanpa baris profil tidak ada yang ditambal
  // Helper penambal satu kolom: ubah nilai profil menjadi string (angka -> String, lainnya lewat `text`), lalu isi
  // `merged[key]` HANYA bila nilainya ada dan kolom pengaturan itu masih kosong (Pengaturan Otomasi menang). Kunci yang
  // terisi dicatat di `fromProfile`.
  const fill = (key: string, value: unknown) => {
    const v = typeof value === 'number' ? String(value) : text(value)  // angka diubah ke teks; lainnya dirapikan
    if (v && isBlank(merged[key])) {  // isi hanya bila ada nilai dan kolom pengaturan masih kosong
      merged[key] = v  // isi kolom
      fromProfile.add(key)  // catat sumbernya profil
    }
  }
  // `.replace(/\s+/g, ' ')`: regex `\s+` = satu atau lebih spasi/tab/baris baru, flag `g` = ganti semua kemunculan;
  // hasilnya semua deretan spasi menjadi satu spasi.
  const fullName = text(profileRow.full_name).replace(/\s+/g, ' ')  // nama lengkap dengan spasi dirapatkan
  if (fullName && isBlank(merged.first_name) && isBlank(merged.last_name)) {  // isi nama hanya bila nama depan dan belakang kosong
    // Destructuring + rest: `first` = kata pertama, `rest` = array kata sisanya. Contoh "Hans Gunawan Putra" ->
    // first "Hans", rest ["Gunawan", "Putra"] -> last_name "Gunawan Putra".
    const [first, ...rest] = fullName.split(' ')  // kata pertama jadi nama depan, sisanya nama belakang
    merged.first_name = first  // isi nama depan
    fromProfile.add('first_name')  // catat sumbernya profil
    if (rest.length) {  // ada nama belakang
      merged.last_name = rest.join(' ')  // isi nama belakang
      fromProfile.add('last_name')  // catat sumbernya profil
    }
  }
  // Pemetaan kolom Profil -> kolom pengaturan: phone -> phone_number, linkedin_url -> linkedin_url, portfolio_url -> website,
  // location -> current_city (kota), location -> country (negara). Kota/negara diturunkan dari teks lokasi bebas oleh
  // cityFromLocation/countryFromLocation (applicant-fallbacks.ts); bila tidak bisa dipastikan hasilnya null dan kolom dilewati.
  fill('phone_number', profileRow.phone)  // telepon profil jadi nomor telepon
  fill('linkedin_url', profileRow.linkedin_url)  // URL LinkedIn
  fill('website', profileRow.portfolio_url)  // URL portofolio jadi website
  fill('current_city', cityFromLocation(profileRow.location))  // kota diturunkan dari lokasi profil
  fill('country', countryFromLocation(profileRow.location))  // negara diturunkan dari lokasi profil
  return { settings: merged, fromProfile, derived }  // kembalikan pengaturan gabungan beserta kunci sumbernya
}

// Catatan: blok JSDoc di bawah ini menerangkan `buildApprovalAnswers` (aturan needs_review), tetapi letaknya
// terpisah dari fungsinya karena disisipi konstanta batas waktu AI. Fungsinya ada sesudah `withTimeout`.
/**
 * Jalankan pertanyaan standar lewat `filler` (default: FormAutofillService.fillField) dan bentuk jawaban
 * yang siap disimpan di approval_requests.answers. Aturannya:
 *   needs_review = needsReview dari filler, ATAU keyakinan tidak tinggi (<= 0,8), ATAU jawaban kosong,
 *                  ATAU jawaban dari AI, ATAU data sumbernya belum diisi pengguna.
 */
// Batas waktu per jawaban. Variabel env APPROVAL_ANSWER_TIMEOUT_MS (milidetik) bisa mengubahnya. `Number(...)` pada env
// yang tidak diisi menghasilkan NaN, jadi `Number.isFinite(...) && > 0` memastikan hanya angka positif yang dipakai;
// selain itu bawaannya 25_000 ms (underscore = pemisah ribuan agar mudah dibaca, nilainya tetap 25000 = 25 detik).
// Kalau diubah: batas terlalu kecil membuat kartu "Mengapa tertarik" sering kosong; terlalu besar membuat pembuatan
// persetujuan menggantung bila rantai model AI lambat.
// The AI question can wait on a whole model chain (Numes, Gemini, OpenRouter free models, Groq, then Anthropic last). Creating the approval
// must not hang on it: after this long the answer is left as "no data, check it yourself".
const rawAnswerTimeout = Number(process.env.APPROVAL_ANSWER_TIMEOUT_MS)  // batas waktu jawaban AI dari env (milidetik)
const AI_ANSWER_TIMEOUT_MS = Number.isFinite(rawAnswerTimeout) && rawAnswerTimeout > 0 ? rawAnswerTimeout : 25_000  // pakai env bila angka positif; selain itu 25 detik

/**
 * Membungkus sebuah Promise dengan batas waktu.
 * Generics `<T>`: tipe hasil Promise (T) dipertahankan; `Promise<T>` masuk, `Promise<T>` keluar.
 * Parameter: `p` = Promise yang dibungkus; `ms` = batas milidetik. Nilai kembali: hasil `p`, atau ditolak (reject) dengan
 * Error "answer timed out after N ms" bila `p` belum selesai.
 * Langkah kerja:
 * 1. Buat `timeout`: Promise yang menolak setelah `ms` lewat `setTimeout`.
 * 2. `Promise.race([p, timeout])`: siapa yang selesai/menolak lebih dulu menang.
 * 3. `.finally(() => clearTimeout(timer))` membersihkan timer supaya tidak menahan proses bila `p` selesai duluan.
 * Kasus tepi: `Promise<never>` = Promise yang tidak pernah berhasil, hanya menolak. `let timer` diisi di dalam
 * executor Promise (jalan sinkron), jadi sudah terisi saat `finally` dipanggil. Catatan: `p` sendiri TIDAK dibatalkan;
 * pekerjaannya terus jalan di latar, hanya hasilnya diabaikan.
 * Kalau diubah: tanpa `clearTimeout`, setiap panggilan meninggalkan timer yang hidup sampai habis.
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>  // penampung id pengatur waktu agar bisa dibersihkan
  const timeout = new Promise<never>((_, reject) => {  // Promise yang menolak (reject) setelah batas waktu
    timer = setTimeout(() => reject(new Error(`answer timed out after ${ms} ms`)), ms)  // pasang pengatur waktu yang menolak dengan galat "timed out"
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))  // balapan: hasil asli atau timeout yang lebih dulu; `finally` membersihkan pengatur waktu
}

/**
 * Membentuk daftar kartu jawaban untuk satu lamaran dari masukan yang sudah dibaca (tidak membaca DB).
 *
 * Parameter: `input` = AnswerInput; `filler` = pengisi (bawaan: `formAutofillService.fillField`; tes memasukkan palsu);
 * `timeoutMs` = batas waktu per pertanyaan (bawaan 25 detik).
 * Nilai kembali: Promise<ApprovalAnswer[]> (satu kartu per pertanyaan standar, sudah melewati flagExperienceMismatch).
 * Aturan needs_review (dihitung di answerOne): true bila filler menyuruh cek, ATAU keyakinan tidak 'high' (<= 0,8), ATAU
 * jawaban kosong, ATAU sumbernya bukan 'rule'/'profile'.
 * Langkah kerja:
 * 1. Tambal Pengaturan Otomasi dengan Profil (`mergeProfileIntoSettings`).
 * 2. Siapkan `run` (bahan bersama semua pertanyaan: konteks untuk AI, pengaturan gabungan, himpunan sumber, filler).
 * 3. Ambil daftar pertanyaan; kartu terikat negara disaring sesuai lowongan dan negara pelamar.
 * 4. Jawab SATU PER SATU (`for ... await`, bukan paralel) lewat `answerOne`.
 * 5. Tandai kartu yang menyebut angka pengalaman berbeda (`flagExperienceMismatch`).
 * Efek samping: memanggil AI (lewat filler) hanya untuk kartu "Mengapa tertarik"; tidak menulis DB.
 * Kalau diubah: menjawab paralel (Promise.all) mempercepat tetapi bisa menembus batas laju model gratis; memangkas
 * batas waktu membuat jawaban AI sering "kosong".
 */
export async function buildApprovalAnswers(
  input: AnswerInput,  // masukan: pengaturan, profil, lowongan
  // Parameter bawaan: bila pemanggil tidak memberi `filler`, dipakai fillField milik singleton formAutofillService.
  filler: Filler = (f, c) => formAutofillService.fillField(f, c),  // pengisi jawaban; bawaan memakai `fillField` milik formAutofillService
  timeoutMs: number = AI_ANSWER_TIMEOUT_MS  // batas waktu tiap jawaban
): Promise<ApprovalAnswer[]> {  // hasil: daftar kartu jawaban
  // Destructuring: mengambil `input.profile` dan `input.job` ke variabel lokal bernama sama.
  const { profile, job } = input
  const merged = mergeProfileIntoSettings(input.settings, input.profileRow, input.workExperiences, input.now)  // gabungkan pengaturan dengan data profil dan riwayat kerja
  // Anotasi `: AnswerRun` memberi tahu TypeScript bentuk objek ini. `ctx` = konteks yang dikirim ke AI/aturan (judul,
  // perusahaan, deskripsi, pengaturan gabungan, profil, lokasi); `job.location ?? null` = null bila lokasi tidak ada.
  // `hasWorkHistory` true hanya bila `workExperiences` array dan tidak kosong.
  const run: AnswerRun = {
    ctx: {  // konteks untuk aturan dan AI:
      jobTitle: job.title,  // judul lowongan
      company: job.company,  // perusahaan
      jobDescription: job.description,  // deskripsi lowongan
      userSettings: merged.settings,  // pengaturan gabungan
      userProfile: profile,  // profil pengguna
      jobLocation: job.location ?? null,  // lokasi lowongan (null bila tak ada)
    },
    settings: merged.settings,  // pengaturan gabungan
    fromProfile: merged.fromProfile,  // kunci yang diisi dari profil
    derived: merged.derived,  // kunci hasil turunan
    email: profile.email,  // email akun
    hasWorkHistory: Array.isArray(input.workExperiences) && input.workExperiences.length > 0,  // punya riwayat kerja bila larik dan tidak kosong
    filler,  // fungsi pengisi
    timeoutMs,  // batas waktu per jawaban
  }

  // Penampung kartu hasil. Dibuat sebelum loop karena diisi bertahap.
  const out: ApprovalAnswer[] = []  // penampung kartu hasil
  // Argumen kedua `standardQuestions` membawa lokasi/deskripsi lowongan dan negara pelamar dari pengaturan gabungan,
  // sehingga kartu "Butuh sponsor visa?" hanya muncul bila relevan.
  // STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-cards.test.ts) | E2E BELUM
  // Kartu terikat negara (sponsor visa) hanya dibuat bila relevan untuk lowongan dan negara pelamar ini.
  const questions = standardQuestions(job.company, {  // daftar pertanyaan baku; kartu visa hanya bila relevan untuk lowongan ini
    job: { location: job.location, description: job.description },  // fakta lowongan
    applicantCountry: merged.settings.country,  // negara pelamar
  })
  // Sekuensial dengan `await` di dalam loop: tiap pertanyaan menunggu yang sebelumnya selesai.
  for (const q of questions) out.push(await answerOne(q, run))  // jawab pertanyaan satu per satu (berurutan)
  return flagExperienceMismatch(out)  // beri catatan bila angka pengalaman di jawaban berbeda dari profil
}

/**
 * Bahan bersama untuk menjawab semua pertanyaan dalam satu putaran. Dipakai dua jalur: `buildApprovalAnswers`
 * (persetujuan baru) dan `refreshApprovalAnswers` (kartu disegarkan saat dibaca). Dengan struktur yang sama, kedua jalur
 * memberi hasil yang sama untuk data yang sama.
 * - ctx: konteks untuk filler. settings: pengaturan gabungan. fromProfile/derived: asal nilai (lihat mergeProfileIntoSettings).
 * - email: email akun. hasWorkHistory: apakah ada riwayat kerja. filler/timeoutMs: pengisi dan batas waktunya.
 */
/** Bahan satu putaran jawaban: dipakai pembuatan persetujuan (buildApprovalAnswers) dan penyegaran saat dibaca (refreshApprovalAnswers). */
interface AnswerRun {
  ctx: FormContext  // konteks pengisian (judul, perusahaan, deskripsi, pengaturan, profil, lokasi)
  /** Pengaturan gabungan (Pengaturan Otomasi + Profil), hasil mergeProfileIntoSettings. */
  settings: Record<string, any>
  fromProfile: Set<string>  // kunci yang diisi dari profil
  derived: Set<string>  // kunci hasil turunan
  email: string | null | undefined  // email akun
  hasWorkHistory: boolean  // punya riwayat kerja
  filler: Filler  // fungsi pengisi
  timeoutMs: number  // batas waktu per jawaban
}

/**
 * Membentuk SATU kartu dari satu pertanyaan standar. Satu-satunya tempat kartu dibuat, jadi aturan keyakinan tidak
 * bisa berbeda antara kartu baru dan kartu yang disegarkan.
 *
 * Parameter: `q` = pertanyaan baku; `run` = bahan putaran (lihat AnswerRun).
 * Nilai kembali: Promise<ApprovalAnswer>.
 * Langkah kerja:
 * 1. Bila pertanyaan butuh data sumber (`requires`) yang kosong: kembalikan kartu kosong, keyakinan 0, wajib dicek.
 * 2. Panggil filler dengan batas waktu. Bila melempar galat atau kehabisan waktu: kartu kosong yang sama.
 * 3. Ubah nilai jawaban ke teks (`asText`).
 * 4. Jawaban dari aturan yang datanya berasal dari Profil diberi source 'profile' dan keyakinan dibatasi
 *    (`PROFILE_CONFIDENCE`, nilai dari hitungan riwayat kerja dibatasi lagi ke 0,7).
 * 5. Koreksi dua kasus yang menyesatkan: "0 tahun" padahal ada riwayat kerja (turun ke 0,4), dan "No" nilai bawaan pada
 *    sponsor visa (turun ke 0,6). Keduanya diberi source 'default'.
 * 6. Hitung needs_review (lihat akhir fungsi).
 * Efek samping: memanggil filler (bisa AI); tidak menulis DB.
 * Kalau diubah: bila cek `missing` dibuang, aturan akan menjawab nilai bawaan (misalnya "0 tahun") dan terlihat yakin
 * padahal pengguna belum mengisi apa pun. Bila `min(...)` pada koreksi diganti dengan penetapan, keyakinan bisa NAIK.
 */
// STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * Satu kartu dari satu pertanyaan standar. Satu-satunya jalur yang membentuk kartu: buildApprovalAnswers (saat persetujuan
 * dibuat) dan refreshApprovalAnswers (saat persetujuan pending dibaca) sama-sama memanggilnya, jadi aturan keyakinan,
 * sumber Profil, dan penanda cek tidak bisa berbeda antara kartu baru dan kartu yang disegarkan.
 */
async function answerOne(q: StandardQuestion, run: AnswerRun): Promise<ApprovalAnswer> {
  const { settings } = run  // pengaturan gabungan
  // `missing` = data sumber belum diisi. Untuk pertanyaan email dipakai `run.email`, selain itu kolom pengaturan yang
  // disebut `requires`. `isBlank(...) || isUnsetNumber(...)`: kosong ATAU angka bernilai tidak sah (gaji 0). Seluruh
  // ekspresi hanya dihitung bila `q.requires` ada (operator ternary `a ? b : false`).
  const missing = q.requires  // data sumber kartu ini belum diisi?
    ? isBlank(q.requires === 'email' ? run.email : settings[q.requires]) ||  // email dari akun; selain itu dari kolom pengaturan yang disebut `requires`
      // Gaji 0 (UI lama menyimpan 0 untuk kolom kosong) belum diisi, bukan jawaban. Masa pemberitahuan 0 jawaban sah (langsung).
      isUnsetNumber(q.requires, settings[q.requires])  // atau angka tidak sah (gaji 0)
    : false  // tanpa `requires` tidak ada syarat data
  if (missing) {  // kartu tanpa data
    // Tanpa data sumber, nilai bawaan aturan (mis. "0 tahun") hanya menyesatkan: kosongkan dan tandai.
    return { question: q.display, answer: '', confidence: 0, needs_review: true, source: 'default' }  // kartu kosong, keyakinan 0, wajib ditinjau
  }
  // `let res: FillResult` dideklarasikan dulu karena diisi di dalam `try`. Bila `await` melempar (galat jaringan, atau
  // timeout dari withTimeout), `catch` mengembalikan kartu kosong, sehingga sisa fungsi hanya jalan saat `res` terisi.
  let res: FillResult  // hasil pengisian (diisi di dalam try)
  try {  // galat atau timeout ditangkap di `catch`
    res = await withTimeout(run.filler(q.field, run.ctx), run.timeoutMs)  // jalankan pengisi dengan batas waktu
  } catch (e) {  // gagal atau timeout
    return { question: q.display, answer: '', confidence: 0, needs_review: true, source: 'default' }  // kartu kosong, wajib ditinjau
  }
  // `res.value` bisa daftar/boolean/string; `asText` memadukannya menjadi satu teks.
  const answer = asText(res.value)  // ubah nilai jadi teks
  // `viaProfile` true bila: sumber 'rule', pertanyaan punya `requires`, kuncinya ada di `fromProfile`, dan jawaban tidak
  // kosong. `!!q.requires` memaksa nilai boolean (double negation).
  // Jawaban aturan yang datanya berasal dari Profil (bukan Pengaturan Otomasi) diberi sumber 'profile'.
  const viaProfile = res.source === 'rule' && !!q.requires && run.fromProfile.has(q.requires) && answer.trim() !== ''  // jawaban aturan yang datanya dari profil
  // `Math.min(...)`: ambil yang lebih kecil, jadi keyakinan hanya bisa turun. `??` memberi 0,85 bila kunci tidak ada di
  // PROFILE_CONFIDENCE. Tanda `!` pada `q.requires!` (non-null assertion) memberi tahu TypeScript bahwa nilainya pasti
  // ada, karena `viaProfile` hanya true bila `q.requires` ada.
  let confidence = viaProfile ? Math.min(res.confidence, PROFILE_CONFIDENCE[q.requires!] ?? 0.85) : res.confidence  // keyakinan: bila dari profil, ambil yang lebih kecil dari hasil dan batas profil
  let source: AnswerSource = viaProfile ? 'profile' : res.source  // asal jawaban: 'profile' bila dari profil
  if (viaProfile && run.derived.has(q.requires!)) confidence = Math.min(confidence, DERIVED_YEARS_CONFIDENCE)  // tahun hasil hitungan dibatasi 0,7
  // `Number(answer.trim()) === 0 && answer.trim() !== ''`: `Number('')` juga 0, jadi cek "bukan kosong" dipakai agar kartu
  // kosong tidak ikut kena aturan ini.
  // Jawaban 0 tahun padahal ada riwayat kerja (mis. nilai bawaan 0 di Pengaturan Otomasi, atau semua peran kurang
  // dari setahun): jangan dilaporkan yakin. Rendah dan wajib dicek pengguna.
  if (q.requires === 'years_of_experience' && run.hasWorkHistory && Number(answer.trim()) === 0 && answer.trim() !== '') {  // jawaban 0 tahun padahal ada riwayat kerja
    confidence = Math.min(confidence, CONTRADICTED_YEARS_CONFIDENCE)  // turunkan keyakinan ke 0,4
    source = 'default'  // asal jadi 'default'
  }
  // `isUnconfirmedVisaDefault` benar bila isinya persis "No" (huruf N besar = nilai bawaan database); pilihan asli
  // pengguna tersimpan huruf kecil "no"/"yes". UNCONFIRMED_DEFAULT_CONFIDENCE = 0,6 ('medium').
  // "No" persis pada sponsor visa adalah nilai bawaan kolom di database, bukan pilihan pengguna (pilihannya
  // tersimpan "no" atau "yes" huruf kecil). Jawabannya tetap ditampilkan, tetapi bukan jawaban yakin: sedang,
  // sumber "belum ada data", dan wajib dicek (uji klik produksi 20 November 2026, temuan 15).
  // Jawaban "No" persis pada sponsor visa dianggap nilai bawaan database, bukan pilihan pengguna.
  if (q.requires === 'require_visa' && isUnconfirmedVisaDefault(settings.require_visa) && answer.trim() !== '') {
    confidence = Math.min(confidence, UNCONFIRMED_DEFAULT_CONFIDENCE)  // turunkan keyakinan ke batas 0,6 (sedang)
    source = 'default'  // asal jadi 'default'
  }
  // needs_review = salah satu dari: (a) filler menyuruh cek, (b) keyakinan bukan 'high', (c) jawaban kosong,
  // (d) sumber bukan 'rule'/'profile' (jawaban AI dan 'default' selalu dicek). Hanya jawaban aturan yang yakin dan
  // tidak kosong yang lolos tanpa tanda.
  return {
    question: q.display,  // teks kartu
    answer,  // jawaban teks
    confidence,  // keyakinan akhir
    source,  // asal akhir
    needs_review:  // perlu ditinjau bila salah satu benar:
      res.needsReview ||  // pengisi menyuruh cek
      confidenceLevel(confidence) !== 'high' ||  // keyakinan bukan tinggi
      answer.trim() === '' ||  // jawaban kosong
      (source !== 'rule' && source !== 'profile'),  // asal bukan aturan atau profil (jawaban AI dan 'default' selalu dicek)
  }
}

/**
 * Mengambil angka tahun pengalaman dari kartu "Total pengalaman kerja (tahun)".
 * Parameter: `answers` = daftar kartu. Nilai kembali: angka tahun, atau null bila kartu tidak ada, berasal dari 'default'
 * (nilai bawaan/kosong), atau teksnya tidak bisa dibaca sebagai angka sah (lihat parseDeclaredYears).
 * Kalau diubah: menghapus pengecualian source 'default' membuat jawaban bawaan "0 tahun" dianggap angka resmi.
 */
/** Angka lama pengalaman yang dipakai jawaban ini: jawaban "Total pengalaman kerja (tahun)" bila bukan nilai bawaan. */
export function experienceYearsFromAnswers(answers: ApprovalAnswer[]): number | null {
  const a = answers.find((x) => x.question === EXPERIENCE_QUESTION)  // cari kartu pengalaman
  if (!a || a.source === 'default') return null  // tidak ada atau datanya belum diisi (asal 'default'): null
  return parseDeclaredYears(a.answer)  // ubah teks jawaban jadi angka tahun
}

/**
 * Menandai kartu yang menyebut lama pengalaman berbeda dari angka resmi.
 *
 * Parameter: `answers` = kartu; `opts.coverLetter` = teks surat (opsional); `opts.figureYears` = angka resmi (opsional;
 * bawaan: dari kartu pengalaman).
 * Nilai kembali: array kartu baru (kartu yang tidak berubah dikembalikan sebagai objek yang sama).
 * Langkah kerja:
 * 1. Tentukan angka resmi `years`. Tanpa angka sah, kembalikan `answers` apa adanya.
 * 2. Bila ada surat, cari klaim durasi di surat yang berbeda dari angka resmi (`findExperienceMismatches`).
 * 3. Untuk tiap kartu: kartu pengalaman diberi catatan bila SURAT berbeda; kartu lain diberi catatan bila TEKS
 *    JAWABANNYA sendiri menyebut durasi yang berbeda.
 * 4. Kartu yang punya catatan baru ditandai needs_review dan catatannya ditambahkan.
 * Kasus tepi: aman dipanggil berulang; catatan yang sudah ada tidak ditulis dua kali.
 * Efek samping: tidak ada (mengembalikan salinan).
 * Kalau diubah: bila pengecekan `fresh` dibuang, tiap pembacaan ulang menumpuk catatan yang sama.
 */
/**
 * Satu angka pengalaman untuk semua teks (BL-017, persetujuan Dealls Artra 3 Desember 2026: surat menulis 16 bulan,
 * jawaban AI dan kolom aturan menulis 3 tahun). Jawaban lain yang menyebut lama pengalaman berbeda dari angka itu
 * ditandai `needs_review` dengan catatan. Bila `coverLetter` diberikan dan berbeda, penandanya dipasang pada kartu
 * "Total pengalaman kerja (tahun)". Tanpa angka sah (`figureYears` kosong dan jawaban tahun belum terisi) tidak ada yang diubah.
 */
export function flagExperienceMismatch(
  answers: ApprovalAnswer[],  // daftar kartu jawaban
  // Parameter objek dengan nilai bawaan `= {}` supaya `opts.coverLetter` aman diakses bila pemanggil tidak memberi opsi.
  opts: { coverLetter?: string | null; figureYears?: number | null } = {}  // opsi: surat lamaran dan angka resmi (opsional)
): ApprovalAnswer[] {  // hasil: kartu yang sama, sebagian diberi catatan
  // `??` (nullish coalescing): pakai `opts.figureYears` kecuali null/undefined (angka 0 tetap dipakai), selain itu angka dari kartu.
  const years = opts.figureYears ?? experienceYearsFromAnswers(answers)  // angka resmi: dari opsi, cadangan dari kartu pengalaman
  if (years === null || years === undefined) return answers  // tanpa angka resmi tidak ada yang diperiksa
  const letterClaims = opts.coverLetter ? findExperienceMismatches(opts.coverLetter, years) : []  // klaim durasi di surat yang berbeda dari angka resmi
  // `.map` membuat array baru: tiap kartu bisa dikembalikan apa adanya atau diganti salinan yang ditambah catatan.
  return answers.map((a) => {  // periksa tiap kartu
    const notes: string[] = []  // catatan untuk kartu ini
    if (a.question === EXPERIENCE_QUESTION) {  // kartu pengalaman: periksa surat lamaran
      if (letterClaims.length > 0) notes.push(experienceMismatchNote(letterClaims, years, 'Surat lamaran'))  // ada klaim berbeda: tambahkan catatan surat
    // Kartu non-pengalaman hanya diperiksa bila jawabannya tidak kosong. `a.question.slice(0, 60)` memotong teks pertanyaan
    // di catatan agar catatan tidak terlalu panjang (bentuknya harus cocok dengan ANSWER_NOTE_RE di bawah).
    } else if (a.answer.trim()) {  // kartu lain: periksa jawabannya hanya bila tidak kosong
      const claims = findExperienceMismatches(a.answer, years)  // klaim durasi di jawaban
      if (claims.length > 0) notes.push(experienceMismatchNote(claims, years, `Jawaban "${a.question.slice(0, 60)}"`))  // ada klaim berbeda: tambahkan catatan jawaban
    }  // akhir pemeriksaan kartu
    if (notes.length === 0) return a  // tidak ada catatan: kartu tidak diubah
    // `notes.filter(n => !(a.note ?? '').includes(n))`: ambil hanya catatan yang BELUM ada di kartu. Bila semua sudah ada,
    // kartu tetap ditandai `needs_review` (bila belum), tanpa mengubah catatan. Bila ada yang baru, catatan lama dan baru
    // digabung dengan spasi (`.filter(Boolean)` membuang string kosong/undefined).
    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
    // Aman dipanggil berulang: catatan yang sudah ada di kartu tidak ditulis dua kali (pembuatan persetujuan memanggil
    // fungsi ini dua kali, dan tulis ulang atau sunting surat memanggilnya lagi pada jawaban yang sudah tersimpan).
    const fresh = notes.filter((n) => !(a.note ?? '').includes(n))  // catatan yang belum ada di kartu
    if (fresh.length === 0) return a.needs_review ? a : { ...a, needs_review: true }  // semua catatan sudah ada: pastikan kartu tetap ditandai tinjau
    return { ...a, needs_review: true, note: [a.note, ...fresh].filter(Boolean).join(' ') }  // gabungkan catatan lama dan baru, tandai perlu ditinjau
  })
}

/**
 * Regex untuk MENGENALI catatan surat lama pada kartu pengalaman, agar bisa dilepas lalu dihitung ulang.
 * Bentuknya harus mengikuti `experienceMismatchNote(..., 'Surat lamaran')` di experience-figure.ts.
 * Bagian pola:
 * - `Surat lamaran menyebut lama pengalaman ` : awal kalimat tetap.
 * - `[\s\S]*?` : karakter apa saja termasuk baris baru (`\s` spasi dan `\S` bukan-spasi digabung), `*?` = sesedikit
 *   mungkin (lazy), cocok dengan daftar klaim seperti "16 bulan", "2 tahun".
 * - `, sedangkan profilmu mencatat ` : penghubung tetap.
 * - `[\d.]+` : satu atau lebih digit atau titik (angka seperti 3 atau 1.5), lalu ` tahun\. ` (titik harus di-escape).
 * - `Periksa dan samakan angkanya sebelum menyetujui\.` : kalimat penutup tetap.
 * - ` ?` di ujung : spasi pemisah antar catatan, opsional.
 * - flag `g` : hapus SEMUA kemunculan, bukan hanya yang pertama.
 * Kalau diubah: bila kalimat di experienceMismatchNote diubah tanpa menyesuaikan regex ini, catatan lama tidak lagi
 * terlepas dan menumpuk (tests/experience-figure-regenerate.test.ts menjaga kecocokannya).
 */
// STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
// Bentuk catatan surat dari experienceMismatchNote(..., 'Surat lamaran'); tests/experience-figure-regenerate.test.ts menjaga kecocokannya.
const LETTER_NOTE_RE = /Surat lamaran menyebut lama pengalaman [\s\S]*?, sedangkan profilmu mencatat [\d.]+ tahun\. Periksa dan samakan angkanya sebelum menyetujui\. ?/g  // regex pengenal catatan surat pada kartu pengalaman: teks tetap + angka yang bervariasi

/**
 * Melepas catatan surat dari kartu pengalaman. Pembungkus tipis `clearNote` dengan penanda 'Surat lamaran menyebut lama
 * pengalaman' dan LETTER_NOTE_RE.
 */
/**
 * Lepas catatan surat lama dari kartu "Total pengalaman kerja (tahun)". Bila tidak ada catatan lain, penanda
 * `needs_review` dikembalikan ke nilai dasarnya (aturan yang sama dengan buildApprovalAnswers), bukan dibiarkan menyala.
 */
function clearLetterNote(a: ApprovalAnswer): ApprovalAnswer {
  return clearNote(a, 'Surat lamaran menyebut lama pengalaman', LETTER_NOTE_RE)  // lepas catatan surat memakai penanda teksnya
}

/**
 * Regex untuk mengenali catatan jawaban lama pada kartu NON-pengalaman. Bentuk dari
 * `experienceMismatchNote(..., 'Jawaban "<pertanyaan>"')`.
 * Bagian pola:
 * - `Jawaban "` lalu `[\s\S]*?` lalu `"` : kata Jawaban, teks pertanyaan dalam tanda petik (apa saja, lazy).
 * - ` menyebut lama pengalaman ` dan `[\s\S]*?` : daftar klaim durasi (lazy).
 * - `, sedangkan profilmu mencatat [\d.]+ tahun\. ` : angka resmi profil.
 * - `Periksa dan samakan angkanya sebelum menyetujui\. ?` : kalimat penutup dengan spasi opsional.
 * - flag `g` : semua kemunculan. Catatan: regex ber-flag `g` aman dipakai dengan `String.replace` (dipakai di sini); pada
 *   `.test()` ia menyimpan `lastIndex` dan bisa memberi hasil bergantian.
 * Kalau diubah: sama dengan LETTER_NOTE_RE; bentuk pola dan bentuk catatan harus tetap sepadan.
 */
// STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
// Bentuk catatan jawaban dari experienceMismatchNote(..., `Jawaban "<pertanyaan>"`), dibuat flagExperienceMismatch pada kartu selain angka pengalaman.
const ANSWER_NOTE_RE = /Jawaban "[\s\S]*?" menyebut lama pengalaman [\s\S]*?, sedangkan profilmu mencatat [\d.]+ tahun\. Periksa dan samakan angkanya sebelum menyetujui\. ?/g  // regex pengenal catatan jawaban pada kartu bukan pengalaman

/**
 * Melepas catatan jawaban dari kartu selain pengalaman (misalnya kartu AI) supaya dihitung ulang terhadap angka
 * pengalaman terbaru. Pembungkus tipis `clearNote` dengan penanda 'Jawaban "' dan ANSWER_NOTE_RE.
 */
/** Lepas catatan jawaban lama dari kartu selain angka pengalaman (mis. kartu AI) supaya dihitung ulang terhadap angka pengalaman terbaru. */
function clearAnswerNote(a: ApprovalAnswer): ApprovalAnswer {
  return clearNote(a, 'Jawaban "', ANSWER_NOTE_RE)  // lepas catatan jawaban memakai penanda teksnya
}

/**
 * Inti pelepas catatan.
 * Parameter: `a` = kartu; `marker` = potongan teks penanda jenis catatan; `noteRe` = regex yang cocok dengan catatan jenis itu.
 * Nilai kembali: kartu tanpa catatan jenis itu, atau kartu yang sama bila tidak ada catatan seperti itu.
 * Langkah kerja:
 * 1. Tanpa `note` atau `note` tidak memuat `marker`: kembalikan kartu apa adanya.
 * 2. Hapus teks yang cocok `noteRe`, lalu rapikan spasi (`\s+` -> satu spasi) dan `trim`.
 * 3. Bila masih ada sisa catatan (jenis lain), simpan sisa itu dan biarkan needs_review.
 * 4. Bila tidak ada sisa, hapus properti `note` dan kembalikan `needs_review` ke nilai dasar (tanpa catatan).
 * Kalau diubah: bila `needs_review` dibiarkan true setelah catatan dilepas, kartu yang sudah benar tetap terlihat "Perlu dicek".
 */
function clearNote(a: ApprovalAnswer, marker: string, noteRe: RegExp): ApprovalAnswer {
  if (!a.note || !a.note.includes(marker)) return a  // tanpa catatan atau penanda tak ada: kartu tidak diubah
  // `.replace(noteRe, '')` menghapus semua teks yang cocok regex; `.replace(/\s+/g, ' ')` memadatkan spasi berderet jadi satu;
  // `.trim()` membuang spasi di ujung. Hasilnya sisa catatan lain, atau string kosong.
  const rest = a.note.replace(noteRe, '').replace(/\s+/g, ' ').trim()  // hapus catatan yang cocok, rapatkan spasi, pangkas
  // Destructuring + rest: ambil `note` ke variabel `_old` (awalan garis bawah = sengaja tidak dipakai) dan sisa properti
  // ke `base`. Jadi `base` = salinan kartu TANPA properti `note`.
  const { note: _old, ...base } = a  // salin kartu tanpa properti `note`
  if (rest) return { ...base, note: rest }  // masih ada catatan lain: pertahankan
  // Dasar needs_review tanpa catatan: sama dengan rumus di answerOne (keyakinan bukan 'high', jawaban kosong, atau
  // sumber bukan rule/profile), hanya di sini 'user' juga dianggap sumber tepercaya karena disunting pengguna sendiri.
  // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
  // Jawaban yang sudah disunting pengguna (source 'user') tidak kembali "Perlu dicek" hanya karena catatannya dilepas.
  const baseline =  // dasar needs_review tanpa catatan (jawaban pengguna dianggap tepercaya)
    confidenceLevel(a.confidence) !== 'high' ||  // keyakinan bukan tinggi
    a.answer.trim() === '' ||  // jawaban kosong
    (a.source !== 'rule' && a.source !== 'profile' && a.source !== 'user')  // asal bukan aturan, profil, atau pengguna
  return { ...base, needs_review: baseline }  // kartu tanpa catatan, dengan needs_review dasar
}

/**
 * Menghitung ulang penanda surat pada jawaban yang sudah tersimpan, sesudah surat berubah.
 * Parameter: `answers` = kartu tersimpan; `coverLetter` = surat terbaru; `figureYears` = angka resmi (boleh kosong).
 * Nilai kembali: kartu baru. Tanpa angka sah, kartu dikembalikan apa adanya.
 * Langkah kerja: (1) lepas catatan surat lama dari kartu pengalaman (`clearLetterNote`); (2) periksa surat baru lewat
 * `flagExperienceMismatch`.
 * Kalau diubah: tanpa langkah (1), catatan surat yang sudah tidak berlaku tidak pernah hilang.
 */
/**
 * Hitung ulang penanda surat pada jawaban yang sudah tersimpan, sesudah suratnya berubah (sunting tangan atau tulis ulang).
 * Catatan surat lama dilepas dulu, lalu surat baru diperiksa: catatan basi hilang, atau catatan baru muncul.
 * Tanpa angka sah (`figureYears` kosong) jawaban tidak diubah.
 */
export function reflagExperienceMismatch(
  answers: ApprovalAnswer[],  // kartu jawaban tersimpan
  coverLetter: string | null | undefined,  // surat lamaran terbaru
  figureYears: number | null | undefined  // angka resmi (opsional)
): ApprovalAnswer[] {
  const years = figureYears ?? experienceYearsFromAnswers(answers)  // angka resmi dari parameter, cadangan dari kartu pengalaman
  if (years === null || years === undefined) return answers  // tanpa angka resmi tidak ada yang diubah
  const cleared = answers.map((a) => (a.question === EXPERIENCE_QUESTION ? clearLetterNote(a) : a))  // lepas catatan surat lama dari kartu pengalaman
  return flagExperienceMismatch(cleared, { coverLetter, figureYears: years })  // hitung ulang catatan terhadap surat baru
}

/**
 * Menghitung ulang penanda surat untuk jawaban tersimpan sebuah persetujuan (dipakai PATCH /:id/cover-letter dan
 * PATCH /:id/answers di api/routes/approval.ts).
 * Parameter: `db`, `userId`, `storedAnswers` (nilai mentah dari kolom jsonb, bertipe unknown), `coverLetter`.
 * Nilai kembali: Promise<kartu baru | null>. null bila tidak ada jawaban tersimpan (tidak ada yang perlu ditulis).
 * Langkah kerja: (1) pastikan `storedAnswers` array tidak kosong; (2) angka resmi = dari kartu pengalaman, jika tidak ada
 * dari Pengaturan Otomasi/profil (`loadDeclaredYears`); (3) `reflagExperienceMismatch`.
 * Efek samping: membaca DB (hanya bila angka tidak ada di kartu); tidak menulis. Penulisan ke DB dilakukan rutenya.
 */
/**
 * Jawaban tersimpan sebuah persetujuan dengan penanda surat yang dihitung ulang dari `coverLetter`. Angka pengalaman
 * memakai urutan yang sama dengan POST /api/approvals: nilai di jawaban, lalu Pengaturan Otomasi/profil. Mengembalikan
 * null bila persetujuan tidak punya jawaban tersimpan (tidak ada yang perlu ditulis).
 */
export async function recomputeExperienceFlag(
  db: AnswersDb,  // klien database
  userId: string,  // id pengguna
  storedAnswers: unknown,  // kartu tersimpan (belum divalidasi)
  coverLetter: string  // surat lamaran terbaru
): Promise<ApprovalAnswer[] | null> {  // hasil: kartu terbaru atau null bila tidak ada kartu
  // `Array.isArray` adalah type guard: di bawah baris ini TypeScript tahu `storedAnswers` adalah array. `as ApprovalAnswer[]`
  // menegaskan bentuk elemennya (tidak diperiksa saat runtime).
  if (!Array.isArray(storedAnswers) || storedAnswers.length === 0) return null  // bukan larik atau kosong: null
  const answers = storedAnswers as ApprovalAnswer[]  // anggap sebagai kartu jawaban
  const figureYears = experienceYearsFromAnswers(answers) ?? (await loadDeclaredYears(db, userId))  // angka resmi dari kartu pengalaman, cadangan dari pengaturan atau profil di database
  return reflagExperienceMismatch(answers, coverLetter, figureYears)  // hitung ulang penanda surat
}

/**
 * Membaca angka pengalaman yang dinyatakan pengguna dari DB: Pengaturan Otomasi (positif) menang, lalu profil.
 * Parameter: `db`, `userId`. Nilai kembali: Promise<number | null>; null bila tidak ada atau gagal dibaca.
 * Padanan SQL: dua query paralel,
 *   SELECT years_of_experience FROM user_automation_settings WHERE user_id = :userId LIMIT 1
 *   SELECT experience_years FROM profiles WHERE id = :userId LIMIT 1
 * `.maybeSingle()` = ambil paling banyak satu baris (null bila tidak ada, tanpa melempar). Galat dari Supabase
 * dikembalikan di properti `error` yang tidak dibaca di sini, jadi galat baca ikut menghasilkan data kosong -> null.
 * Kalau diubah: mengganti urutan sumber membuat angka kartu berbeda dari angka di surat lamaran.
 */
/** Angka pengalaman yang dinyatakan pengguna (Pengaturan Otomasi, lalu profil). Galat baca = null (tidak ada pemeriksaan). */
export async function loadDeclaredYears(db: AnswersDb, userId: string): Promise<number | null> {
  try {  // galat database ditangkap di `catch`
    // Destructuring bersarang: `Promise.all` mengembalikan array dua hasil; tiap hasil berbentuk `{ data, error }` dan
    // `{ data: settings }` mengganti nama `data` menjadi `settings`. Kedua query jalan paralel.
    const [{ data: settings }, { data: profileRow }] = await Promise.all([  // dua query paralel
      db.from('user_automation_settings').select('years_of_experience').eq('user_id', userId).maybeSingle(),  // SELECT years_of_experience FROM user_automation_settings WHERE user_id = ? LIMIT 1
      db.from('profiles').select('experience_years').eq('id', userId).maybeSingle(),  // SELECT experience_years FROM profiles WHERE id = ? LIMIT 1
    ])
    return declaredYearsFrom(settings, profileRow)  // pilih angka resmi (pengaturan positif menang, lalu profil)
  // Optional catch binding (tanpa variabel): galat apa pun menjadi null supaya pemeriksaan angka pengalaman dilewati.
  } catch {
    return null  // galat database: null supaya pemeriksaan dilewati
  }
}

/**
 * Versi murni (tanpa DB) dari angka resmi: panggil `resolveDeclaredYears` lalu ambil `.years`. `?.years ?? null` = null
 * bila hasilnya null. Dipisah dari loadDeclaredYears agar bisa dipakai penyegaran yang sudah punya baris di tangan.
 */
/** Angka pengalaman yang dinyatakan pengguna dari baris yang sudah terbaca: Pengaturan Otomasi positif menang atas profil. */
function declaredYearsFrom(
  settings: Record<string, any> | null | undefined,  // baris pengaturan (bisa null)
  profileRow: Record<string, any> | null | undefined  // baris profil (bisa null)
): number | null {
  return resolveDeclaredYears(settings?.years_of_experience, profileRow?.experience_years)?.years ?? null  // ambil `.years` hasil `resolveDeclaredYears`, atau null
}

/**
 * Apakah nilai dianggap kosong: null/undefined, atau string yang kosong setelah di-trim. Angka 0 BUKAN kosong
 * (urusan angka 0 ditangani `isUnsetNumber`).
 */
function isBlank(v: unknown): boolean {
  return v == null || (typeof v === 'string' && v.trim() === '')  // kosong bila null/undefined atau string kosong setelah dipangkas (angka 0 tidak kosong)
}

/**
 * Bentuk minimal klien Supabase yang dibutuhkan file ini: cukup punya `from(table)`. Hasil `from` bertipe `any` karena rantai
 * query builder-nya panjang. Tujuan bentuk longgar ini: tes bisa memasukkan database palsu (FakeDb) tanpa Supabase asli.
 */
/** Minimal shape of the Supabase client used here. */
export interface AnswersDb {
  from(table: string): any  // hanya butuh `from(tabel)`; hasilnya `any` karena rantai query tak bisa diketik penuh
}

// Catatan: dua blok JSDoc berurutan di bawah ini. Yang pertama sebenarnya menerangkan `prepareApprovalAnswers`
// (yang ada jauh di bawah); yang kedua menerangkan `loadAchievementRows`. Sisa penataan ulang kode.
/**
 * Baca data pengguna dan lowongan, lalu bangun jawaban. Tidak pernah melempar: kegagalan apa pun
 * menghasilkan daftar kosong, supaya pengajuan persetujuan tidak tertahan oleh fitur pratinjau ini.
 */
/**
 * Membaca penghargaan pengguna dari tabel `achievements` sebagai bahan konteks prompt.
 * Parameter: `db`, `userId`. Nilai kembali: Promise<any[]> (baris mentah; array kosong bila gagal/tidak ada).
 * Padanan SQL:
 *   SELECT title, category, issuer, achievement_date, description, is_featured, created_at
 *   FROM achievements WHERE user_id = :userId
 *   ORDER BY achievement_date DESC NULLS LAST LIMIT 50
 * `nullsFirst: false` = baris tanpa tanggal ditaruh paling akhir. Batas 50 baris di sini; pengurangan menjadi maksimal 8
 * baris konteks dilakukan nanti oleh `buildAchievementLines`.
 * Kasus tepi: gagal membaca = array kosong dan peringatan di log (jawaban dibuat tanpa daftar ini).
 */
/**
 * Penghargaan dan publikasi pengguna sebagai baris konteks (maks. 8). Membaca tabel `achievements`; kegagalan
 * membaca tidak boleh menggagalkan jawaban lain, jadi hasilnya kosong dan jawaban dibuat tanpa daftar ini.
 */
async function loadAchievementRows(db: AnswersDb, userId: string): Promise<any[]> {
  try {  // galat membaca tabel ditangkap di `catch`
    const { data } = await db  // query penghargaan tanpa memeriksa galat (gagal = daftar kosong)
      .from('achievements')  // tabel penghargaan dan publikasi
      .select('title, category, issuer, achievement_date, description, is_featured, created_at')  // kolom yang dibutuhkan prompt dan penjaga klaim
      .eq('user_id', userId)  // hanya milik pengguna ini
      .order('achievement_date', { ascending: false, nullsFirst: false })  // terbaru dulu; tanggal kosong di akhir
      .limit(50)  // maksimal 50 baris
    return Array.isArray(data) ? data : []  // larik hasil, atau kosong bila bentuk salah
  } catch (e) {  // gagal membaca
    console.warn('[approval-answers] penghargaan tidak terbaca, jawaban dibuat tanpa daftar ini:', (e as Error)?.message)  // catat peringatan
    return []  // kembalikan daftar kosong
  }
}

/**
 * Membaca pendidikan pengguna (IPK, status studi) untuk prompt dan penjaga klaim.
 * Padanan SQL:
 *   SELECT institution, degree, field_of_study, start_year, end_year, is_current, gpa, max_gpa
 *   FROM education WHERE user_id = :userId LIMIT 20
 * Kasus tepi: gagal = array kosong + peringatan.
 */
/** Pendidikan pengguna (IPK, status studi) untuk prompt dan penjaga klaim. Kegagalan membaca = kosong, jawaban tetap dibuat. */
async function loadEducationRows(db: AnswersDb, userId: string): Promise<any[]> {
  try {  // galat ditangkap di `catch`
    const { data } = await db  // query pendidikan
      .from('education')  // tabel pendidikan
      .select('institution, degree, field_of_study, start_year, end_year, is_current, gpa, max_gpa')  // kolom: institusi, gelar, jurusan, tahun, status studi, IPK
      .eq('user_id', userId)  // hanya milik pengguna ini
      .limit(20)  // maksimal 20 baris
    return Array.isArray(data) ? data : []  // larik hasil, atau kosong bila bentuk salah
  } catch (e) {  // gagal membaca
    console.warn('[approval-answers] pendidikan tidak terbaca, jawaban dibuat tanpa data ini:', (e as Error)?.message)  // catat peringatan
    return []  // kembalikan daftar kosong
  }
}

/**
 * Tiga "tingkat" kolom yang dicoba saat membaca `work_experiences`, dari lengkap ke minimal:
 * 'full' (termasuk notes dan description), 'no_notes' (tanpa notes/description), 'base' (hanya tanggal dan is_current).
 * Alasan adanya: database production kadang belum menjalankan migrasi kolom baru. Membaca kolom yang belum ada membuat
 * Postgres menolak seluruh query (kode 42703), jadi kode mundur satu tingkat sampai query berhasil.
 */
type WorkExpSchemaTier = 'full' | 'no_notes' | 'base'  // tiga tingkat kolom: lengkap, tanpa `notes`, hanya dasar
// Masa berlaku cache tingkat kolom: 5 menit (5 * 60 * 1000 milidetik).
const WORK_EXP_SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000  // cache tingkat kolom berlaku 5 menit
// `WeakMap` = peta yang kuncinya berupa objek dan tidak menahan objek itu di memori (bila objek db hilang, entri ikut
// dibersihkan). Kuncinya instance `db`, nilainya `{ tier, checkedAt }`. Padanan Laravel: seperti `Cache::remember` per
// koneksi, tetapi disimpan di memori proses.
// Cache per instance db agar panggilan berikutnya tidak terus menembak query 42703 sementara tiap FakeDb test tetap terisolasi.
const workExpTierByDb = new WeakMap<object, { tier: WorkExpSchemaTier; checkedAt: number }>()  // peta klien database ke tingkat kolom yang berhasil dan waktu pengecekannya

// Kolom yang dipilih per tingkat (string yang diteruskan ke `.select(...)`). Padanan SQL: daftar kolom setelah SELECT.
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
const WORK_EXP_SELECTS: Record<WorkExpSchemaTier, string> = {
  full: 'start_date, end_date, is_current, employment_type, role_title, notes, description',  // lengkap: semua kolom riwayat kerja
  no_notes: 'start_date, end_date, is_current, employment_type, role_title',  // tanpa kolom `notes`
  base: 'start_date, end_date, is_current',  // hanya kolom dasar tanggal
}

/**
 * Mengenali galat "kolom tidak ada" dari Supabase/Postgres.
 * Parameter: `error` = objek galat dari Supabase; `colPattern` = regex pesan yang menandakan kolom/skema bermasalah.
 * Nilai kembali: true bila galat berarti kolom hilang.
 * Kode: '42703' = undefined_column (kode galat Postgres untuk kolom tidak ada); 'PGRST204' = kode PostgREST untuk kolom
 * tidak ditemukan di cache skema. Cadangan: cocokkan teks pesan dengan `colPattern`.
 * Kalau diubah: bila galat jaringan ikut dianggap "kolom hilang", kode menurunkan tingkat tanpa perlu.
 */
function isMissingWorkExpColError(error: any, colPattern: RegExp): boolean {
  if (!error) return false  // tanpa galat: bukan masalah kolom
  return error.code === '42703' || error.code === 'PGRST204' || colPattern.test(String(error.message ?? ''))  // kode `42703` (Postgres), `PGRST204` (PostgREST), atau pesan memuat pola nama kolom
}

/**
 * Menghapus cache tingkat kolom untuk satu `db` (dipakai tes atau setelah migrasi). Tanpa argumen, tidak melakukan apa-apa.
 */
/** Reset cache deteksi kolom `work_experiences` (untuk pengujian atau setelah migrasi). */
export function resetWorkExperienceSchemaCache(db?: object): void {
  if (db) workExpTierByDb.delete(db)  // hapus cache tingkat untuk `db` itu bila diberikan
}

/**
 * Membaca riwayat kerja pengguna (untuk menghitung tahun pengalaman) dengan penurunan tingkat kolom otomatis.
 *
 * Parameter: `db`, `userId`. Nilai kembali: array baris, atau null bila gagal (jawaban dibuat tanpa hitungan ini).
 * Langkah kerja:
 * 1. Tentukan tingkat awal: dari cache bila masih segar (< 5 menit), kalau tidak mulai dari 'full'.
 * 2. Susun daftar tingkat yang akan dicoba (dari tingkat awal sampai 'base').
 * 3. Untuk tiap tingkat: jalankan query. Bila berhasil, catat ke cache (lewat rememberSuccess) dan kembalikan datanya.
 * 4. Bila galat, dan galat itu "kolom tidak ada" dan masih ada tingkat berikutnya: turunkan tingkat di cache dan coba lagi.
 *    Selain itu kembalikan null.
 * Padanan SQL: SELECT <kolom tingkat> FROM work_experiences WHERE user_id = :userId LIMIT 100.
 * Efek samping: memperbarui cache WeakMap.
 * Kalau diubah: bila cache tidak ada, tiap permintaan akan menabrak galat 42703 dulu sebelum turun tingkat.
 */
/**
 * Periode kerja pengguna untuk menghitung tahun pengalaman. Gagal membaca = null (jawaban dibuat tanpa hitungan ini,
 * seperti sebelum fitur ini ada), jadi pengajuan persetujuan tidak tertahan.
 * Hasil deteksi kolom di-cache per instance DB (TTL 5 menit) agar kolom yang belum dimigrasi tidak memicu 42703 berulang.
 */
async function loadWorkExperiences(db: AnswersDb, userId: string): Promise<Array<Record<string, any>> | null> {
  try {  // galat tak terduga ditangkap di `catch`
    // `typeof db === 'object' && db !== null`: pengaman karena WeakMap hanya menerima objek sebagai kunci. `cacheFresh` true bila
    // cache ada dan umurnya kurang dari TTL. `freshTier` = tingkat awal (dari cache bila segar, kalau tidak 'full').
    const cached = typeof db === 'object' && db !== null ? workExpTierByDb.get(db) : undefined  // catatan tingkat di cache untuk klien ini (hanya bila `db` berupa objek)
    const cacheFresh = cached !== undefined && Date.now() - cached.checkedAt < WORK_EXP_SCHEMA_CACHE_TTL_MS  // cache segar bila ada dan umurnya kurang dari 5 menit
    const freshTier: WorkExpSchemaTier = cacheFresh ? cached.tier : 'full'  // tingkat awal: dari cache bila segar, selain itu 'full'

    // Mencatat tingkat baru di cache dengan waktu sekarang.
    const setTier = (tier: WorkExpSchemaTier) => {
      if (typeof db === 'object' && db !== null) {  // hanya bila `db` objek (WeakMap butuh kunci objek)
        workExpTierByDb.set(db, { tier, checkedAt: Date.now() })  // simpan tingkat dan waktu cek sekarang
      }
    }
    // `rememberSuccess`: dipanggil saat query berhasil. Bila tingkat 'full', cache dihapus (kolom lengkap ada). Bila tingkat
    // turun, dicatat. Bila tingkat sama dengan cache yang masih segar, `checkedAt` TIDAK diperbarui agar cache tetap bisa
    // kedaluwarsa (lihat alasan di komentar di bawah).
    // Cache hanya dicatat saat tingkat kolom turun. Saat bacaan sukses pada tingkat yang sama, `checkedAt` tidak
    // disegarkan: kalau disegarkan, lalu lintas yang rutin membuat cache tidak pernah kedaluwarsa dan kolom `notes`
    // yang baru dimigrasi tidak pernah dicoba lagi sampai proses dimulai ulang.
    const rememberSuccess = (tier: WorkExpSchemaTier) => {
      if (tier === 'full') {  // tingkat 'full' berhasil: cache dihapus
        if (typeof db === 'object' && db !== null) workExpTierByDb.delete(db)  // hapus catatan cache
      } else if (!(cacheFresh && cached.tier === tier)) {  // tingkat turun dan bukan sama dengan cache segar: catat
        setTier(tier)  // simpan tingkat
      }
    }

    // Daftar tingkat yang akan dicoba, berurutan, dimulai dari `freshTier`.
    const tiers: WorkExpSchemaTier[] =
      freshTier === 'full' ? ['full', 'no_notes', 'base'] : freshTier === 'no_notes' ? ['no_notes', 'base'] : ['base']  // urutan tingkat yang dicoba mulai dari tingkat awal

    // Loop dengan indeks `i` karena butuh tahu apakah ini tingkat terakhir dan tingkat berikutnya (`tiers[i + 1]`).
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i]  // tingkat yang sedang dicoba
      // Query Supabase = SELECT <kolom> FROM work_experiences WHERE user_id = :userId LIMIT 100. Hasil `{ data, error }`;
      // Supabase tidak melempar untuk galat query, ia mengisi `error`.
      const { data, error } = await db.from('work_experiences').select(WORK_EXP_SELECTS[tier]).eq('user_id', userId).limit(100)
      if (!error) {  // query berhasil
        rememberSuccess(tier)  // catat tingkat yang berhasil
        return Array.isArray(data) ? data : null  // kembalikan larik riwayat kerja, atau null bila bentuk salah
      }
      // Regex pesan galat, flag `i` (tidak peka huruf besar-kecil). Pada tingkat 'full': cocok bila pesan memuat salah satu dari
      // `notes`, `employment_type`, `role_title`, `does not exist` (pesan Postgres untuk kolom tidak ada), atau `schema cache`
      // (pesan PostgREST). `|` = ATAU. Pada tingkat lain, `notes` tidak lagi dicurigai karena sudah tidak dipilih.
      const pattern = tier === 'full' ? /notes|employment_type|role_title|does not exist|schema cache/i : /employment_type|role_title|does not exist|schema cache/i
      // Berhenti dan kembalikan null bila galatnya bukan soal kolom, atau sudah tingkat terakhir (`i === tiers.length - 1`).
      if (!isMissingWorkExpColError(error, pattern) || i === tiers.length - 1) {  // galat bukan soal kolom, atau sudah tingkat terakhir
        return null  // menyerah: null
      }
      // Turunkan tingkat di cache lalu ulangi loop dengan tingkat berikutnya.
      setTier(tiers[i + 1])  // turunkan tingkat di cache, lalu loop mencoba tingkat berikutnya
    }
    return null  // tidak ada yang berhasil: null
  } catch (e) {  // galat tak terduga
    console.warn('[approval-answers] riwayat kerja tidak terbaca, tahun pengalaman tidak dihitung:', (e as Error)?.message)  // catat peringatan
    return null  // null (tahun pengalaman tidak dihitung)
  }
}

/**
 * Pintu masuk dari rute POST / persetujuan: membaca data pengguna dan lowongan dari DB lalu membangun kartu jawaban.
 * Tidak pernah melempar: kegagalan apa pun menghasilkan daftar kosong, supaya pengajuan persetujuan tidak tertahan oleh
 * fitur pratinjau ini.
 *
 * Parameter: `db`; `args` = `{ userId, email?, jobId?, jobTitle, company }`; `filler?` = pengisi opsional (untuk tes).
 * Nilai kembali: Promise<ApprovalAnswer[]> (kosong bila gagal).
 * Langkah kerja:
 * 1. Jalankan SEMUA pembacaan data paralel lewat satu `Promise.all`: pengaturan otomasi, profil, keterampilan, lowongan
 *    (bila ada jobId), penghargaan, pendidikan, riwayat kerja.
 * 2. Susun baris penghargaan (tahun dikoreksi lebih dulu), fakta penjaga klaim, dan baris pendidikan.
 * 3. Panggil `buildApprovalAnswers` dengan semua bahan itu.
 * Padanan SQL: SELECT * FROM user_automation_settings WHERE user_id=:u; SELECT * FROM profiles WHERE id=:u;
 * SELECT name, category, proficiency_level FROM user_skills WHERE user_id=:u; SELECT description, location FROM jobs WHERE id=:jobId.
 * Efek samping: memanggil AI (lewat buildApprovalAnswers); tidak menulis DB.
 * Kalau diubah: memindah `try` ke luar fungsi membuat galat DB menggagalkan pembuatan persetujuan.
 */
export async function prepareApprovalAnswers(
  db: AnswersDb,  // klien database
  args: { userId: string; email?: string | null; jobId?: string | null; jobTitle: string; company: string },  // id pengguna, email akun, id lowongan (opsional), judul, perusahaan
  filler?: Filler  // pengisi jawaban opsional (tes mengganti)
): Promise<ApprovalAnswer[]> {  // hasil: daftar kartu jawaban (kosong bila gagal)
  try {  // galat apa pun ditangkap di `catch`
    // Destructuring array tujuh hasil sekaligus dari `Promise.all`. Empat yang pertama berbentuk `{ data }` (hasil query
    // Supabase, diganti nama), tiga terakhir sudah berupa array (hasil fungsi pembaca di atas).
    const [{ data: settings }, { data: profileRow }, { data: skills }, { data: jobRow }, achievementRows, educationRows, workExperiences] = await Promise.all([  // tujuh data diambil sekaligus (paralel)
      db.from('user_automation_settings').select('*').eq('user_id', args.userId).maybeSingle(),  // SELECT * FROM user_automation_settings WHERE user_id = ? LIMIT 1
      db.from('profiles').select('*').eq('id', args.userId).maybeSingle(),  // SELECT * FROM profiles WHERE id = ? LIMIT 1
      // Keterampilan dibaca bersama kategori dan tingkat (`proficiency_level`) agar penjaga klaim tahu tingkat bahasa
      // (English 3 dari 5 bukan "fluent").
      // STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/approval-answers-claim-guards.test.ts) | E2E BELUM
      // Kategori dan tingkat dibaca: jawaban "Mengapa tertarik" memakai tingkat bahasa (English 3 dari 5 bukan "fluent").
      db.from('user_skills').select('name, category, proficiency_level').eq('user_id', args.userId),  // SELECT name, category, proficiency_level FROM user_skills WHERE user_id = ?
      // Ternary: bila ada jobId, ambil deskripsi dan lokasi lowongan; bila tidak, janji yang langsung selesai dengan `{ data: null }`
      // (`Promise.resolve`) supaya bentuk hasil sama.
      args.jobId ? db.from('jobs').select('description, location').eq('id', args.jobId).maybeSingle() : Promise.resolve({ data: null }),  // SELECT description, location FROM jobs WHERE id = ? LIMIT 1 (hanya bila ada id lowongan)
      loadAchievementRows(db, args.userId),  // baca penghargaan
      loadEducationRows(db, args.userId),  // baca pendidikan
      loadWorkExperiences(db, args.userId),  // baca riwayat kerja
    ])
    // `withCanonicalAchievementYears` mengoreksi tahun penghargaan; `buildAchievementLines` mengubahnya menjadi baris teks
    // (maks. 8 baris) untuk prompt.
    // STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/approval-answers-claim-guards.test.ts) | E2E BELUM
    // Tahun penghargaan dikoreksi (tanggal isian 2025-01-01 untuk makalah ICIC-APTIKOM 2026) sebelum jadi baris prompt.
    const achievements = buildAchievementLines(withCanonicalAchievementYears(achievementRows))  // baris penghargaan untuk prompt AI
    // `buildClaimFacts` merangkum fakta yang boleh diklaim AI (bahasa dengan tingkat, IPK, penghargaan, pengalaman) untuk
    // penjaga klaim pada jawaban teks panjang.
    // STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
    const claimFacts = buildClaimFacts({ skills, education: educationRows, achievements: achievementRows, workExperiences })  // fakta resmi untuk penjaga klaim
    const educationLines = educationPromptLines(educationRows)  // baris pendidikan untuk prompt
    // `return await` (bukan `return` saja) disengaja: dengan `await`, galat dari buildApprovalAnswers tertangkap `catch` di
    // bawah dan fungsi mengembalikan []. Tanpa `await`, galat lolos dari try/catch.
    return await buildApprovalAnswers(
      {  // masukan untuk penyusun kartu:
        // `?? {}` / `?? null`: kolom bernilai null bila baris tidak ditemukan; diganti nilai kosong yang aman.
        settings: settings ?? {},
        profileRow: profileRow ?? null,  // baris profil, null bila tak ada
        workExperiences,  // riwayat kerja
        profile: {  // data profil untuk prompt:
          email: args.email ?? null,  // email akun
          // `(skills ?? []).map(s => s.name).filter(Boolean)`: ambil nama keterampilan, buang yang kosong.
          skills: (skills ?? []).map((s: any) => s.name).filter(Boolean),
          // Spread bersyarat: bila ada penghargaan, sisipkan properti `achievements`; bila tidak, sisipkan objek kosong (properti
          // tidak dibuat sama sekali). Pola yang sama untuk `educationLines`.
          ...(achievements.length > 0 ? { achievements } : {}),
          claimFacts,  // fakta klaim
          ...(educationLines.length > 0 ? { educationLines } : {}),  // baris pendidikan hanya bila ada
        },  // akhir data profil
        job: {  // data lowongan:
          title: args.jobTitle,  // judul lowongan
          company: args.company,  // perusahaan
          description: String(jobRow?.description ?? ''),  // deskripsi lowongan (kosong bila tak ada)
          location: typeof jobRow?.location === 'string' ? jobRow.location : null,  // lokasi lowongan bila teks, selain itu null
        },
      },
      filler  // pengisi jawaban
    )
  } catch (e) {  // gagal menyusun jawaban
    console.warn('[approval-answers] gagal menyiapkan jawaban:', (e as Error)?.message)  // catat peringatan
    return []  // kembalikan daftar kosong
  }
}

// Bagian "penyegaran kartu" (UAT-050): bahan dan fungsi di bawah ini dipakai saat persetujuan pending DIBACA.
// Alurnya: GET /api/approvals/pending atau /:id -> refreshPendingApprovals -> loadAnswerSources (baca data terbaru, sekali)
// -> refreshApprovalAnswers (hitung ulang kartu berbasis pengaturan per persetujuan) -> bila berubah, tulis ke
// approval_requests.answers dan kembalikan nilai segar ke layar.
// STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * Penyegaran kartu jawaban persetujuan pending (UAT-050, jalan buntu). Kartu disimpan sekali saat persetujuan dibuat,
 * jadi pengguna yang mengisi Profil sesudahnya melihat kartu "(kosong: isi dulu di Profil atau Pengaturan Agen)" tanpa
 * jalan keluar. Saat persetujuan pending dibaca, kartu berbasis pengaturan (pertanyaan dengan `requires`) dihitung ulang
 * dari pengaturan, profil, dan riwayat kerja pengguna SEKARANG lewat answerOne, jalur yang sama dengan pembuatan
 * persetujuan. Kartu tanpa `requires` (jawaban AI "Mengapa tertarik...") tidak disentuh dan model tidak dipanggil.
 */

/**
 * Data pengguna yang dibaca sekali per permintaan lalu dipakai untuk menyegarkan banyak persetujuan sekaligus:
 * pengaturan, baris profil, dan riwayat kerja. (Satu permintaan GET /pending bisa memuat banyak persetujuan, jadi data
 * dibaca satu kali, bukan satu kali per kartu.)
 */
/** Data pengguna yang dibaca sekali per permintaan untuk menyegarkan banyak persetujuan. */
export interface AnswerSources {
  settings: Record<string, any>  // baris pengaturan otomasi
  profileRow: Record<string, any> | null  // baris profil (bisa null)
  workExperiences: Array<Record<string, any>>  // riwayat kerja
}

/**
 * Membaca tiga sumber data penyegaran.
 * Parameter: `db`, `userId`. Nilai kembali: AnswerSources, atau null bila ada yang gagal dibaca.
 * Padanan SQL: SELECT * FROM user_automation_settings WHERE user_id=:u; SELECT * FROM profiles WHERE id=:u; dan
 * riwayat kerja lewat loadWorkExperiences.
 * Kenapa null, bukan data separuh: kartu yang dihitung dari data separuh akan menimpa jawaban yang benar dengan kosong,
 * jadi lebih aman membiarkan kartu tersimpan.
 * Kalau diubah: bila galat diabaikan (bukan null), data kosong akibat gangguan DB bisa menghapus jawaban kartu.
 */
/**
 * Baca pengaturan, profil, dan riwayat kerja pengguna. null bila ada yang gagal dibaca: kartu tersimpan dibiarkan,
 * karena kartu yang dihitung dari data separuh akan menimpa jawaban yang benar dengan kosong.
 */
export async function loadAnswerSources(db: AnswersDb, userId: string): Promise<AnswerSources | null> {
  try {  // galat tak terduga ditangkap di `catch`
    const [settingsRes, profileRes, workExperiences] = await Promise.all([  // tiga bacaan sekaligus (paralel)
      db.from('user_automation_settings').select('*').eq('user_id', userId).maybeSingle(),  // SELECT * FROM user_automation_settings WHERE user_id = ? LIMIT 1
      db.from('profiles').select('*').eq('id', userId).maybeSingle(),  // SELECT * FROM profiles WHERE id = ? LIMIT 1
      loadWorkExperiences(db, userId),  // baca riwayat kerja (null bila gagal)
    ])
    // Pengecekan galat eksplisit untuk dua query Supabase (yang tidak melempar) dan `null` dari riwayat kerja.
    // `?.` aman bila hasilnya undefined.
    if (settingsRes?.error || profileRes?.error || workExperiences === null) return null
    return { settings: settingsRes?.data ?? {}, profileRow: profileRes?.data ?? null, workExperiences }  // kembalikan tiga sumber data
  } catch (e) {  // gagal tak terduga
    console.warn('[approval-answers] data pengguna tidak terbaca, kartu tidak disegarkan:', (e as Error)?.message)  // catat peringatan
    return null  // null: kartu tidak disegarkan
  }
}

/**
 * Mengubah nilai apa pun menjadi string kanonis (urutan kunci objek terurut) supaya dua kartu bisa dibandingkan isinya.
 * Perlu karena jsonb Postgres menyimpan kunci dalam urutan lain dari yang ditulis, jadi `JSON.stringify` biasa bisa
 * menganggap dua kartu sama isinya sebagai berbeda.
 * Langkah kerja (rekursif): array -> `[` elemen-elemen kanonis dipisah koma `]`; objek -> `{` pasangan "kunci":nilai
 * dengan kunci diurutkan (`.sort()`) dan properti undefined dibuang `}`; nilai primitif -> `JSON.stringify`.
 * `JSON.stringify(v) ?? 'null'`: `JSON.stringify(undefined)` menghasilkan undefined, diganti 'null'.
 * Kalau diubah: tanpa `.sort()` atau tanpa penyaringan undefined, `sameAnswers` salah menyebut kartu "berubah" lalu
 * menulis ke DB pada setiap pembacaan.
 */
/** Bandingkan isi kartu tanpa peduli urutan kunci: jsonb Postgres menyimpan kunci dalam urutan lain dari yang ditulis. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`  // larik: gabung elemen kanonis dalam kurung siku
  if (v && typeof v === 'object') {  // objek: kunci diurutkan agar urutan kunci tidak memengaruhi
    const o = v as Record<string, unknown>  // perlakukan sebagai objek berkunci string
    return `{${Object.keys(o)  // susun `{kunci:nilai,...}`
      .filter((k) => o[k] !== undefined)  // buang nilai undefined
      .sort()  // urutkan kunci
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)  // pasangan `"kunci":nilai-kanonis`
      .join(',')}}`  // gabung dengan koma
  }
  return JSON.stringify(v) ?? 'null'  // nilai biasa: teks JSON (undefined jadi 'null')
}

/**
 * Apakah dua kartu (atau daftar kartu) sama isinya, tanpa peduli urutan kunci. Dipakai `refreshPendingApprovals` untuk
 * memutuskan perlu tidaknya menulis ke DB.
 */
export function sameAnswers(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)  // dua nilai sama isinya bila bentuk kanoniknya sama
}

/**
 * Menghitung ulang kartu berbasis pengaturan dari data terbaru, kartu lain dipertahankan.
 *
 * Parameter: `stored` = nilai mentah kolom answers; `sources` = AnswerSources; `args` = `{ email?, company, jobTitle?,
 * coverLetter?, now? }`; `filler` = pengisi (bawaan fillField).
 * Nilai kembali: Promise<kartu baru | null>. null bila tidak ada kartu tersimpan.
 * Langkah kerja:
 * 1. Tambal pengaturan dengan profil, siapkan `run` (AI dimatikan dengan `use_ai: false`).
 * 2. Buat peta teks pertanyaan -> pertanyaan baku, hanya untuk pertanyaan yang punya `requires`.
 * 3. Telusuri kartu tersimpan: bila kartu itu berbasis pengaturan dan bukan hasil sunting pengguna, hitung ulang lewat
 *    `answerOne`; selain itu pertahankan.
 * 4. Tentukan angka resmi; lepas catatan jawaban lama pada kartu yang tidak dihitung ulang (kartu AI).
 * 5. Hitung ulang penanda surat (`reflagExperienceMismatch`).
 * Efek samping: tidak memanggil AI dan tidak menulis DB (penulisan dilakukan refreshPendingApprovals).
 * Kalau diubah: bila `use_ai: false` dibuang, membaca persetujuan memanggil model AI dan menjadi lambat dan berbiaya.
 */
/**
 * Kartu tersimpan sebuah persetujuan pending dengan kartu berbasis pengaturan dihitung ulang dari `sources`. Urutan dan
 * kartu lain dipertahankan. Catatan angka pengalaman (BL-017) dihitung ulang dari surat `coverLetter` dan angka
 * pengalaman terkini lewat reflagExperienceMismatch, urutan angka yang sama dengan POST /api/approvals (nilai di kartu,
 * lalu Pengaturan Otomasi/profil). Mengembalikan null bila tidak ada kartu tersimpan.
 */
export async function refreshApprovalAnswers(
  stored: unknown,  // kartu tersimpan di baris persetujuan
  sources: AnswerSources,  // data terbaru dari pengaturan, profil, riwayat kerja
  args: { email?: string | null; company: string; jobTitle?: string | null; coverLetter?: string | null; now?: Date },  // email, perusahaan, judul, surat lamaran, jam patokan
  filler: Filler = (f, c) => formAutofillService.fillField(f, c)  // pengisi jawaban; bawaan `fillField`
): Promise<ApprovalAnswer[] | null> {  // hasil: daftar kartu baru, atau null bila tak ada kartu
  // Tidak ada kartu tersimpan -> tidak ada yang disegarkan (null).
  if (!Array.isArray(stored) || stored.length === 0) return null
  const merged = mergeProfileIntoSettings(sources.settings, sources.profileRow, sources.workExperiences, args.now)  // gabungkan pengaturan dengan profil dan riwayat kerja
  // Versi penyegaran dari bahan putaran: `jobDescription` kosong dan `skills` kosong karena AI tidak dipakai; `email` dari
  // argumen; `hasWorkHistory` dari jumlah riwayat kerja.
  const run: AnswerRun = {
    ctx: {  // konteks pengisian untuk aturan:
      jobTitle: args.jobTitle ?? '',  // judul lowongan
      company: args.company,  // perusahaan
      jobDescription: '',  // deskripsi dikosongkan karena AI tidak dipakai
      // use_ai dimatikan: pertanyaan berbasis pengaturan dijawab aturan, dan membaca persetujuan tidak boleh memanggil model.
      userSettings: { ...merged.settings, use_ai: false },  // AI dimatikan agar membaca persetujuan tidak memanggil model
      userProfile: { email: args.email ?? null, skills: [] },  // profil: email saja, tanpa skill
    },
    settings: merged.settings,  // pengaturan gabungan
    fromProfile: merged.fromProfile,  // kunci yang diisi dari profil
    derived: merged.derived,  // kunci hasil turunan
    email: args.email ?? null,  // email
    hasWorkHistory: sources.workExperiences.length > 0,  // ada riwayat kerja bila daftar tidak kosong
    filler,  // fungsi pengisi
    timeoutMs: AI_ANSWER_TIMEOUT_MS,  // batas waktu per jawaban
  }
  // `Map` teks pertanyaan -> pertanyaan baku, hanya untuk pertanyaan berbasis pengaturan (`requires` ada). Tanpa argumen
  // `ctx`, semua kartu termasuk yang terikat negara ikut terdaftar. `[q.display, q] as const` membuat pasangan bertipe
  // tuple (bukan array biasa) agar `new Map(...)` menerimanya.
  const settingsBased = new Map(standardQuestions(args.company).filter((q) => q.requires).map((q) => [q.display, q] as const))  // peta teks pertanyaan ke pertanyaan baku untuk kartu berbasis pengaturan

  const next: ApprovalAnswer[] = []  // daftar kartu hasil
  // `stored as ApprovalAnswer[]`: penegasan tipe (isi jsonb dipercaya bentuknya). Telusuri kartu satu per satu, berurutan.
  for (const card of stored as ApprovalAnswer[]) {  // proses tiap kartu tersimpan
    // `q` = pertanyaan baku bila kartu valid (objek dengan `question` bertipe string) dan teksnya cocok dengan pertanyaan
    // berbasis pengaturan; selain itu undefined. Kartu AI dan kartu hasil sunting tidak dihitung ulang.
    const q = card && typeof card.question === 'string' ? settingsBased.get(card.question) : undefined  // pertanyaan baku untuk kartu ini (undefined bila bukan kartu berbasis pengaturan)
    // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
    // Kartu yang sudah ditulis pengguna (source 'user') tidak dihitung ulang dari pengaturan: sunting pengguna tidak boleh tertimpa.
    next.push(q && card.source !== 'user' ? await answerOne(q, run) : card)  // hitung ulang kartu berbasis pengaturan yang bukan hasil sunting pengguna; selain itu pertahankan kartu
  }

  // Angka resmi: dari kartu pengalaman yang baru dihitung, atau dari pengaturan/profil bila kartu pengalaman kosong.
  const figureYears = experienceYearsFromAnswers(next) ?? declaredYearsFrom(sources.settings, sources.profileRow)  // angka resmi dari kartu pengalaman baru, cadangan dari pengaturan atau profil
  // Catatan jawaban lama pada kartu yang tidak dihitung ulang (kartu AI) dilepas dulu: angka pengalaman bisa berubah sejak
  // catatan itu ditulis. Tanpa angka sah tidak ada yang diperiksa, jadi catatannya dibiarkan.
  // Bila ada angka resmi, lepas catatan jawaban lama pada kartu yang TIDAK dihitung ulang (kartu AI); kartu berbasis
  // pengaturan sudah baru dari `answerOne`.
  const cleared = figureYears === null ? next : next.map((c) => (settingsBased.has(c.question) ? c : clearAnswerNote(c)))  // lepas catatan jawaban lama pada kartu AI (angka bisa berubah)
  return reflagExperienceMismatch(cleared, args.coverLetter, figureYears)  // hitung ulang catatan surat lalu kembalikan kartu
}

/**
 * Menyegarkan kartu persetujuan pending milik pengguna untuk layar Persetujuan.
 *
 * Generics `<T extends Record<string, any>>`: berlaku untuk baris dengan bentuk apa pun asal berupa objek; baris yang
 * dikembalikan bertipe sama dengan masukan.
 * Parameter: `db`; `userId`; `email` = email akun; `rows` = baris `approval_requests`; `warn` = pencatat peringatan
 * (bawaan `console.warn`; rute memberi logger Fastify).
 * Nilai kembali: Promise<T[]> dengan urutan sama seperti `rows`.
 * Langkah kerja:
 * 1. Pilih kandidat: status 'pending' dan punya kartu. Tidak ada kandidat -> kembalikan `rows` apa adanya.
 * 2. Baca sumber data sekali (`loadAnswerSources`); gagal -> kembalikan `rows` apa adanya.
 * 3. Untuk tiap baris kandidat (paralel): hitung ulang kartu. Galat -> pakai kartu tersimpan.
 * 4. Bila hasil berbeda dari yang tersimpan (`sameAnswers`): jadwalkan penulisan ke DB dan kembalikan baris dengan kartu segar.
 * 5. Tunggu semua penulisan selesai, lalu kembalikan hasil.
 * Padanan SQL penulisan: UPDATE approval_requests SET answers = :segar WHERE id = :id AND user_id = :userId AND status = 'pending'.
 * Kasus tepi: gagal menulis hanya dicatat; nilai segar tetap dikirim ke layar. Syarat `status = 'pending'` mencegah
 * menimpa persetujuan yang sudah disetujui/ditolak.
 * Kalau diubah: bila `.eq('status','pending')` dibuang, persetujuan yang sudah diproses bisa ikut tertimpa.
 */
/**
 * Segarkan kartu persetujuan pending milik `userId` untuk dibaca layar Persetujuan (GET /api/approvals/pending dan
 * GET /api/approvals/:id). Data pengguna dibaca sekali untuk semua baris. Kartu yang berubah ikut ditulis ke
 * approval_requests.answers (hanya baris milik pengguna yang masih `pending`) supaya persetujuan, worker, dan ekstensi
 * membaca nilai yang sama dengan layar. Tidak pernah melempar: gagal membaca atau menulis mengembalikan kartu yang ada
 * (galat tulis dicatat, nilai segar tetap dikembalikan).
 */
export async function refreshPendingApprovals<T extends Record<string, any>>(
  db: AnswersDb,  // klien database
  userId: string,  // id pengguna
  email: string | null | undefined,  // email akun
  rows: T[],  // baris persetujuan hasil query
  // Parameter bawaan: bila `warn` tidak diberikan, cetak ke console. `(e as Error)?.message ?? e` = tampilkan pesan bila ada.
  warn: (message: string, err?: unknown) => void = (m, e) => console.warn(m, (e as Error)?.message ?? e)
): Promise<T[]> {  // hasil: baris yang sama dengan kartu disegarkan
  // Saring baris: hanya yang `status === 'pending'` dan `answers` berupa array tidak kosong. `r?.status` aman bila r null.
  const candidates = rows.filter((r) => r?.status === 'pending' && Array.isArray(r.answers) && r.answers.length > 0)  // kandidat: baris `pending` dengan kartu tidak kosong
  if (candidates.length === 0) return rows  // tidak ada kandidat: kembalikan apa adanya
  const sources = await loadAnswerSources(db, userId)  // baca data terbaru satu kali untuk semua baris
  if (!sources) return rows  // data tak terbaca: kembalikan apa adanya

  // Penampung janji (Promise) penulisan ke DB; ditunggu di akhir.
  const writes: Array<Promise<void>> = []  // penampung penulisan ke database
  // `rows.map(async (row) => ...)` menghasilkan array Promise; `Promise.all` menunggu semuanya. Jadi tiap baris diproses paralel.
  const out = await Promise.all(
    rows.map(async (row) => {  // proses tiap baris paralel
      // `includes(row)` membandingkan referensi objek yang sama dengan hasil filter; baris non-kandidat dikembalikan tanpa diubah.
      if (!candidates.includes(row)) return row
      let refreshed: ApprovalAnswer[] | null  // kartu hasil penyegaran
      try {  // galat satu baris tidak boleh membatalkan baris lain
        refreshed = await refreshApprovalAnswers(row.answers, sources, {  // hitung ulang kartu dari data terbaru
          email,  // email akun
          company: String(row.company ?? ''),  // nama perusahaan
          jobTitle: typeof row.job_title === 'string' ? row.job_title : null,  // judul lowongan bila teks
          coverLetter: typeof row.cover_letter === 'string' ? row.cover_letter : null,  // surat lamaran bila teks
        })
      // Galat penghitungan ulang pada satu baris tidak membatalkan baris lain.
      } catch (e) {
        warn('[approval-answers] kartu gagal disegarkan, kartu tersimpan dipakai:', e)  // catat peringatan
        return row  // pakai kartu tersimpan
      }
      // Tidak ada kartu (null) atau isinya sama dengan yang tersimpan: tidak ada yang perlu ditulis.
      if (!refreshed || sameAnswers(refreshed, row.answers)) return row
      // Fungsi async yang langsung dipanggil (IIFE: `(async () => { ... })()`): menghasilkan Promise yang dimasukkan ke
      // `writes`. Penulisan dimulai sekarang tetapi ditunggu bersama di akhir.
      writes.push(
        (async () => {  // penulisan dijalankan sekarang, ditunggu di akhir
          try {  // galat penulisan tidak boleh menjatuhkan layar
            const { error } = await db  // UPDATE approval_requests SET answers = ? WHERE id = ? AND user_id = ? AND status = 'pending'
              .from('approval_requests')  // tabel persetujuan
              .update({ answers: refreshed })  // isi kartu segar
              .eq('id', row.id)  // baris ini
              .eq('user_id', userId)  // hanya milik pengguna ini
              .eq('status', 'pending')  // hanya selama masih pending
            if (error) warn('[approval-answers] kartu segar belum tersimpan, nilai segar tetap dikirim ke layar:', error)  // gagal menulis: peringatan (layar tetap dapat kartu segar)
          } catch (e) {  // galat tak terduga
            warn('[approval-answers] kartu segar belum tersimpan, nilai segar tetap dikirim ke layar:', e)  // peringatan
          }
        })()
      )
      // Kembalikan salinan baris dengan `answers` diganti kartu segar (spread, properti `answers` setelahnya menimpa).
      return { ...row, answers: refreshed }  // salinan baris dengan kartu segar
    })  // akhir pemrosesan satu baris
  )
  // Menunggu semua penulisan selesai sebelum membalas (galat sudah ditangkap di dalam IIFE, jadi tidak ada yang menolak).
  await Promise.all(writes)
  return out  // kembalikan baris hasil
}

/**
 * Membersihkan kartu kiriman klien (body POST / persetujuan) sebelum dipakai.
 * Parameter: `raw` = nilai apa pun (unknown). Nilai kembali: ApprovalAnswer[] yang sudah dibersihkan (kosong bila bukan array).
 * Aturan per kartu: bukan objek atau `question` bukan string -> dilewati; `question` dipotong 300 karakter; `answer` 2000;
 * `confidence` dijepit ke 0..1 (nilai bukan angka menjadi 0); `needs_review` true kecuali dikirim persis `false`;
 * `source` hanya boleh 'rule'/'ai'/'default'/'profile', selain itu 'default'.
 * Catatan keamanan: rute POST / masih menurunkan keyakinan klien ke maksimal 0,5, memaksa needs_review true dan
 * source 'default', sehingga klien tidak bisa memalsukan skor keyakinan.
 * Kalau diubah: `source: 'user'` sengaja tidak ada di daftar, jadi klien tidak bisa menyamar sebagai hasil sunting pengguna.
 */
/** Terima `answers` kiriman klien hanya bila bentuknya benar; buang sisanya. */
export function sanitizeClientAnswers(raw: unknown): ApprovalAnswer[] {
  if (!Array.isArray(raw)) return []  // bukan larik: kosong
  const out: ApprovalAnswer[] = []  // penampung kartu bersih
  for (const a of raw) {  // periksa tiap elemen
    // `(a as any).question`: elemen `raw` bertipe unknown, jadi di-cast `any` untuk mengakses properti tanpa pemeriksaan tipe.
    if (!a || typeof a !== 'object' || typeof (a as any).question !== 'string') continue
    const c = Number((a as any).confidence)  // keyakinan sebagai angka
    out.push({  // tambahkan kartu bersih
      question: String((a as any).question).slice(0, 300),  // pertanyaan dipotong 300 karakter
      answer: String((a as any).answer ?? '').slice(0, 2000),  // jawaban dipotong 2000 karakter
      confidence: Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0,  // keyakinan dijepit 0..1; bukan angka jadi 0
      needs_review: (a as any).needs_review !== false,  // perlu ditinjau kecuali sengaja false
      source: ['rule', 'ai', 'default', 'profile'].includes((a as any).source) ? (a as any).source : 'default',  // asal harus salah satu nilai sah; selain itu 'default'
    })
  }
  return out  // kembalikan daftar bersih
}

/**
 * Mengambil surat lamaran dari tabel `ai_applications` milik pengguna.
 * Parameter: `db` (bentuk minimal `{ from }`), `userId`, `applicationId`. Nilai kembali: teks surat (sudah di-trim), atau null
 * bila tidak ada, bukan milik pengguna, atau kosong. Galat apa pun -> null.
 * Padanan SQL: SELECT cover_letter FROM ai_applications WHERE id = :applicationId AND user_id = :userId LIMIT 1.
 * Syarat `user_id` mencegah satu pengguna memakai surat milik pengguna lain.
 * Catatan: variabel lokal `text` di dalam fungsi ini menimpa (shadow) fungsi `text` di tingkat modul; tidak masalah
 * karena helper modul tidak dipakai di sini.
 * Dipakai oleh POST / di api/routes/approval.ts: bila klien tidak mengirim surat tetapi ada draf AI milik pengguna
 * (`ownedApplicationId`), suratnya diambil dari sini.
 */
/** Ambil cover_letter dari ai_applications milik pengguna; null bila tidak ada, bukan milik pengguna, atau kosong. */
export async function coverLetterFromApplication(db: { from(t: string): any }, userId: string, applicationId: string): Promise<string | null> {  // klien database minimal
  try {  // galat ditangkap di `catch`
    const { data } = await db.from('ai_applications').select('cover_letter').eq('id', applicationId).eq('user_id', userId).maybeSingle()  // SELECT cover_letter FROM ai_applications WHERE id = ? AND user_id = ? LIMIT 1
    const text = typeof data?.cover_letter === 'string' ? data.cover_letter.trim() : ''  // teks surat dipangkas
    return text || null  // surat tidak kosong, selain itu null
  } catch {  // gagal membaca
    return null  // null
  }
}
