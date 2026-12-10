/**
 * personal-fact-extras.ts: pelengkap pengenal "pertanyaan yang hanya boleh dijawab pengguna", dan satu pintu masuk `classifyPersonalFact` untuk backend dan worker.
 *
 * PERAN FILE
 * personal-fact-questions.ts (salinan dari frontend) mengenali sembilan kelas fakta pribadi, tetapi belum semua jenis pertanyaan formulir ATS. File ini menambahkan sepuluh kelas lain: usia minimal, pemakaian produk perusahaan, nomor identitas (NIK atau KTP), kesanggupan hadir di kantor, rujukan karyawan, status penduduk tetap (PR atau green card), tawaran kerja lain beserta tenggatnya, persetujuan khusus (notetaker AI, perekaman wawancara), magang terakhir sebelum lulus, dan penilaian kemahiran diri; ditambah kelas `prior_employment` dan `demographics` versi lebih luas. Fungsi utamanya `classifyPersonalFact(label, options)`: mengembalikan kelas dan alasan bila pertanyaan hanya bisa dijawab pengguna, atau `null` bila AI boleh menjawabnya dari profil. Fungsinya murni: tanpa jaringan, tanpa database. Satu-satunya impor adalah personal-fact-questions.ts.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: api/routes/ai.ts, services/ai-pipeline.service.ts (menolak menjawab lewat model), services/extension-planner.ts (perencana isian ekstensi), services/form-autofill.service.ts (pengisi formulir otomatis).
 * - Worker: personalFactGuard.ts dan googleForms.ts memanggil salinannya sebelum mengisi formulir.
 * - Memanggil: personal-fact-questions.ts (`personalFactCategory`, `PERSONAL_FACT_REASON`).
 * - Pertanyaan yang cocok TIDAK dijawab model: kolomnya dikosongkan dan kartunya ditandai "Perlu dicek", sehingga pengguna yang menjawab.
 *
 * SALINAN (DUA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/personal-fact-extras.ts   (sumber kebenaran)
 *   2. worker/src/lib/personal-fact-extras.ts
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend dan worker adalah dua repositori yang dideploy sendiri-sendiri, sehingga worker tidak bisa mengimpor dari folder backend. Pelengkap ini sengaja DIPISAHKAN dari personal-fact-questions.ts karena berkas itu adalah salinan dari frontend dan tidak boleh diubah di sini. Tes worker/tests/personal-fact-questions.test.ts membandingkan kedua berkas byte demi byte (dilewati bila backend tidak ada di samping worker); backend/tests/personal-fact-questions.test.ts menguji perilaku klasifikator. Ubah di backend lalu salin ke worker. Entri `self_rating` di tabel EXTRA_RULES berstatus BEKU (penanda STATUS UAT-021 di dalam tabel): jangan diubah kecuali tugasnya menyebut file ini.
 *
 * ANALOGI LARAVEL
 * Seperti sekumpulan Rule validasi tambahan yang dicoba berurutan sesudah Rule bawaan; yang pertama cocok menentukan kelas. Kelas inilah yang menyebabkan permintaan "dibelokkan" ke pengguna.
 *
 * DAFTAR ISI
 * - ExtraPersonalFactCategory, NeedsUserCategory: tipe kelas tambahan dan gabungan seluruh kelas.
 * - EXTRA_PERSONAL_FACT_REASON: penjelasan ke pengguna per kelas tambahan.
 * - PersonalFactVerdict: bentuk hasil klasifikasi.
 * - NAME_AS_ON_ID, AGE_NUMBER: potongan regex pembantu.
 * - EXTRA_RULES: tabel pasangan [kelas, regex].
 * - reasonOf: mengambil alasan dari kelas apa pun.
 * - classifyPersonalFact: fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa aturan tambahan hanya menguji LABEL, bukan pilihan jawaban? Pilihan jawaban sering berisi kata umum ("Yes", "Remote", "Hybrid") yang bisa memicu kelas yang salah. Aturan frontend yang lebih dulu dipakai menguji label DAN pilihan; aturan tambahan lebih ketat sehingga hanya label.
 * 2. Kenapa "Nama lengkap (sesuai KTP)" tidak dianggap pertanyaan nomor identitas? `NAME_AS_ON_ID` membuang keterangan seperti "(sesuai KTP)" di ujung label sebelum diuji, sebab yang ditanyakan namanya, bukan nomornya.
 * 3. Kenapa angka usia butuh pola khusus (`AGE_NUMBER`)? Supaya "at least 18 months" atau "over 21 projects" tidak dianggap pertanyaan usia: angka 18 atau 21 harus diikuti tanda tanya, titik, akhir teks, atau kata "years/of age/or older".
 * 4. Kenapa "PR" ditangani hati-hati? "PR" bisa berarti pull request atau public relations, jadi hanya dikenali bersama kata "status" atau "holder", atau pada akhir kalimat "Are you a (Singapore) PR?".
 * 5. Kenapa persetujuan kebijakan privasi tidak masuk kelas `consent` di sini? Kotak wajib persetujuan pemrosesan data sudah ditangani jalur lain (consent-auto-check.ts dan consentGate.ts), jadi kelas ini hanya untuk persetujuan yang benar-benar keputusan pengguna.
 */

// Pelengkap klasifikator pertanyaan fakta pribadi (personal-fact-questions.ts, salinan dari frontend).
//
// Klasifikator frontend belum mengenali beberapa pertanyaan formulir ATS yang juga hanya bisa dijawab pengguna: usia
// minimal 18 tahun, pemakaian produk perusahaan, nomor identitas (NIK atau KTP), kesanggupan hadir di kantor, rujukan dari
// karyawan atau pimpinan, dan "currently employed by <perusahaan>". Temuan audit formulir Lever (Palantir SG New Grad)
// menambah empat kelas lagi: status penduduk tetap (PR atau green card), tawaran kerja lain beserta tenggatnya,
// persetujuan (AI notetaker, perekaman wawancara, penyimpanan atau pembagian data di luar lamaran ini), dan magang terakhir
// sebelum lulus. Persetujuan wajib berupa kebijakan privasi atau syarat dan ketentuan sengaja tidak termasuk: itu ditangani
// jalur kotak persetujuan yang sudah ada (CONSENT_RE di planner, CONSENT_CHECKBOX_LABEL di worker). Berkas ini
// menambahkannya tanpa mengubah salinan frontend, dan memberi satu pintu masuk untuk backend dan worker: `classifyPersonalFact`.
//
// Berkas ini disalin byte demi byte ke worker/src/lib/personal-fact-extras.ts; ubah keduanya sekaligus. Tes worker
// (tests/personal-fact-questions.test.ts) memeriksa kesamaannya. Fungsi murni, satu-satunya impor adalah salinan frontend.

// Impor dari `personal-fact-questions.js`: `PERSONAL_FACT_REASON` (tabel alasan kelas bawaan), `personalFactCategory` (klasifikator bawaan dari frontend), dan tipe `PersonalFactCategory` (kata `type` berarti hanya dipakai saat kompilasi, hilang dari JavaScript). Akhiran `.js` memang ditulis walau berkasnya `.ts`, aturan modul ESM di backend.
import { PERSONAL_FACT_REASON, personalFactCategory, type PersonalFactCategory } from './personal-fact-questions.js'

/**
 * ExtraPersonalFactCategory: sepuluh kelas fakta pribadi tambahan (tipe gabungan literal string).
 *
 *   - age_requirement: usia minimal (18 atau 21 tahun).
 *   - product_usage: apakah pengguna memakai produk perusahaan.
 *   - national_id: nomor identitas (NIK, KTP, NPWP, SSN).
 *   - office_attendance: kesanggupan hadir di kantor, hybrid, atau pindah lokasi.
 *   - employee_referral: rujukan atau rekomendasi dari karyawan.
 *   - permanent_residency: status penduduk tetap (permanent resident atau green card).
 *   - competing_offers: tawaran kerja lain dan tenggatnya.
 *   - consent: persetujuan yang menjadi keputusan pengguna (notetaker AI, perekaman).
 *   - final_internship: apakah ini magang terakhir sebelum lulus.
 *   - self_rating: penilaian kemahiran diri (skill atau bahasa).
 */
export type ExtraPersonalFactCategory =
  | 'age_requirement' // usia minimal (18 atau 21 tahun)
  | 'product_usage' // apakah pengguna memakai produk perusahaan
  | 'national_id' // nomor identitas (NIK, KTP, NPWP, SSN)
  | 'office_attendance' // kesanggupan hadir di kantor, hybrid, atau pindah lokasi
  | 'employee_referral' // rujukan dari karyawan atau pimpinan
  | 'permanent_residency' // status penduduk tetap (PR atau green card)
  | 'competing_offers' // tawaran kerja lain beserta tenggatnya
  | 'consent' // persetujuan khusus (notetaker AI, perekaman wawancara)
  | 'final_internship' // apakah ini magang terakhir sebelum lulus
  | 'self_rating' // penilaian kemahiran diri (skill atau bahasa)

/**
 * NeedsUserCategory: gabungan (union) seluruh kelas: sembilan kelas dari personal-fact-questions.ts ditambah sepuluh kelas tambahan di sini. Dipakai sebagai tipe hasil `classifyPersonalFact` dan oleh worker (personalFactGuard.ts).
 */
export type NeedsUserCategory = PersonalFactCategory | ExtraPersonalFactCategory

/**
 * EXTRA_PERSONAL_FACT_REASON: alasan singkat (bahasa Indonesia, untuk pengguna) per kelas tambahan, bernada sama dengan PERSONAL_FACT_REASON.
 *
 * `Record<ExtraPersonalFactCategory, string>` mewajibkan satu alasan untuk setiap kelas tambahan; bila kelas baru ditambahkan tetapi lupa diberi alasan, TypeScript menolak kompilasi.
 */
/** Penjelasan ke pengguna untuk kelas tambahan, dengan nada yang sama dengan PERSONAL_FACT_REASON. */
export const EXTRA_PERSONAL_FACT_REASON: Record<ExtraPersonalFactCategory, string> = {
  age_requirement: 'Usiamu hanya kamu yang tahu.', // pesan untuk pertanyaan usia
  product_usage: 'Pemakaian produk perusahaan ini hanya kamu yang tahu.', // pesan untuk pertanyaan pemakaian produk perusahaan
  national_id: 'Nomor identitas hanya kamu yang boleh mengisi.', // pesan untuk pertanyaan nomor identitas
  office_attendance: 'Kesanggupan hadir di kantor atau pindah lokasi hanya kamu yang bisa memastikan.', // pesan untuk pertanyaan kehadiran di kantor atau pindah lokasi
  employee_referral: 'Rujukan dari karyawan atau pimpinan hanya kamu yang tahu.', // pesan untuk pertanyaan rujukan karyawan
  permanent_residency: 'Status penduduk tetap (permanent resident atau green card) hanya kamu yang tahu.', // pesan untuk pertanyaan status penduduk tetap
  competing_offers: 'Tawaran kerja lain dan tenggatnya hanya kamu yang tahu.', // pesan untuk pertanyaan tawaran kerja lain
  consent: 'Persetujuan (rekaman, notetaker AI, penggunaan data) hanya kamu yang boleh memutuskan.', // pesan untuk pertanyaan persetujuan khusus
  final_internship: 'Apakah ini magang terakhirmu sebelum lulus hanya kamu yang tahu.', // pesan untuk pertanyaan magang terakhir
  self_rating: 'Penilaian kemahiranmu sendiri (skill atau bahasa) hanya kamu yang bisa memberikan.', // pesan untuk pertanyaan penilaian kemahiran diri
}

/**
 * PersonalFactVerdict: hasil klasifikasi: `category` (kelas) dan `reason` (kalimat alasan untuk pengguna, ditampilkan di kartu).
 */
export interface PersonalFactVerdict {
  // Kelas pertanyaan yang cocok (gabungan kelas bawaan dan tambahan), mis. `'national_id'`.
  category: NeedsUserCategory
  // Penjelasan untuk pengguna mengapa pertanyaan ini tidak dijawab AI, mis. "Nomor identitas hanya kamu yang boleh mengisi."
  reason: string
}

/**
 * NAME_AS_ON_ID: regex pembuang keterangan "sesuai KTP" di ujung label.
 *
 * "Nama lengkap (sesuai KTP)" menanyakan NAMA, bukan nomor KTP; keterangan di belakang label dibuang sebelum diuji supaya kata "ktp" di dalamnya tidak memicu kelas `national_id`.
 *
 * Bagian pola: `\s*[(\[]?\s*` = spasi lalu kurung buka opsional; `(?:sesuai|as per|as on|as in|according to|based on)` = frasa penunjuk; `\s+(?:ktp|ijazah|identitas|paspor|passport|akta|id|nik)\b` = nama dokumen; `[^)\]]*` = sisa teks sampai kurung tutup; `[)\]]?\s*$` = kurung tutup opsional sampai akhir teks. Flag `i` = tidak membedakan huruf besar kecil.
 */
/** "Nama lengkap (sesuai KTP)" menanyakan nama, bukan nomornya: keterangan di belakang label dibuang sebelum diuji. */
const NAME_AS_ON_ID =
  // Pola: spasi, lalu (opsional) kurung buka, lalu kata "sesuai / as per / as on / as in / according to / based on" diikuti ktp, ijazah, identitas, paspor, passport, akta, id, atau nik, lalu isi sampai kurung tutup, lalu akhir teks (`$`). Cocok pada "Nama lengkap (sesuai KTP)" dan dibuang oleh `replace`, sehingga yang tersisa "Nama lengkap".
  /\s*[(\[]?\s*(?:sesuai|as per|as on|as in|according to|based on)\s+(?:ktp|ijazah|identitas|paspor|passport|akta|id|nik)\b[^)\]]*[)\]]?\s*$/i

/**
 * AGE_NUMBER: potongan pola (string, dibangun dengan `String.raw` supaya backslash tidak perlu ditulis dua kali) untuk angka batas usia.
 *
 * Isinya: angka 18, 21, "eighteen", atau "twenty-one" yang HARUS langsung diikuti (lookahead `(?=...)`, tidak ikut dikonsumsi) oleh tanda tanya, akhir teks, tanda baca (koma, titik, titik koma, kurung tutup), kata "years" atau "yrs", "y.o", "of age", atau "or/and older/above/over". Karena itu "at least 18 months" atau "over 21 projects" tidak cocok.
 */
// Angka usia harus berdiri sendiri: "at least 18 months" atau "over 21 projects" bukan pertanyaan usia.
const AGE_NUMBER = String.raw`(?:18|21|eighteen|twenty[- ]one)(?=\s*(?:\?|$|[,.;)]|years?\b|yrs?\b|y\.?o\b|of age|(?:or|and) (?:older|above|over)))`

/**
 * EXTRA_RULES: tabel aturan tambahan, dicoba berurutan pada label; kelas pertama yang regex-nya cocok menang. Tiap elemen adalah pasangan `[kelas, regex]` bertipe `[NeedsUserCategory, RegExp]`.
 *
 * Cara membaca regex: `\b` = batas kata; `(?:a|b)` = salah satu tanpa menangkap; `[^?]{0,40}` = paling banyak 40 karakter selain tanda tanya (menjaga dua kata kunci tetap dalam satu pertanyaan); `(?!...)` = lookahead negatif (syarat "tidak boleh diikuti ..."); flag `i` = abaikan besar kecil huruf.
 *
 * Kalau diubah: menambah kata ke satu regex memperluas pertanyaan yang diblokir dari AI (lebih banyak kartu "Perlu dicek"); pola terlalu longgar menahan pertanyaan biasa. Urutan elemen menentukan kelas bila satu label cocok dengan dua pola. Tes personal-fact-questions di backend dan worker menyimpan contoh label nyata yang harus dikenali dan yang tidak boleh.
 */
const EXTRA_RULES: Array<[NeedsUserCategory, RegExp]> = [
  // Aturan 1 dari `EXTRA_RULES`: pasangan `[kelas, regex]` untuk `prior_employment`.
  [
    // Kelas prior_employment versi tambahan: "currently/previously ... employed by/at/with", "have you ever been employed/an employee/intern", "are you currently an employee", dan "work(s/ed/ing) for us/this company". Melengkapi aturan frontend yang sudah mengenali "pernah bekerja di sini".
    'prior_employment',
    // Regex: "currently/previously/ever/formerly/presently ... employed/engaged/contracted/retained by/at/with", atau "have you ever been employed / an employee / intern / contractor / consultant", atau "are you currently an employee/employed", atau "work(s/ed/ing) for/at us / our company / this company". Flag `i` = tidak membedakan huruf besar kecil.
    /\b(?:currently|previously|ever|formerly|presently)\b[^?]{0,40}\b(?:been\s+)?(?:employed|engaged|contracted|retained)\s+(?:by|at|with)\b|\bhave you (?:ever )?been (?:employed|an? (?:employee|intern|contractor|consultant))\b|\bare you (?:currently |presently )?(?:an? )?(?:current )?(?:employee|employed)\b|\bwork(?:s|ed|ing)?\s+(?:for|at)\s+(?:us|our company|this company|the company)\b/i,
  ],
  // Aturan 2: pasangan `[kelas, regex]` untuk `age_requirement`.
  [
    // Kelas age_requirement. Dibangun dengan `new RegExp(string, 'i')` karena pola menyisipkan `${AGE_NUMBER}` ke dalam template string `String.raw`. Cocok untuk: angka 18/21 + "years of age/old" atau "or older"; "at least/over/above/older than/minimum age" + angka; "age of majority/requirement/limit"; "legal age"; versi Indonesia (usia/umur/berusia ... 18, "18 tahun", "delapan belas tahun").
    'age_requirement',
    // `new RegExp(pola, 'i')`: regex dibangun dari string karena memakai `${AGE_NUMBER}`.
    new RegExp(
      // Pola string mentah (`String.raw`, backslash apa adanya): angka usia + "years of age/old", "or older", "and older/over"; atau "at least/over/above/older than/minimum age" + angka; atau "age of majority/requirement/limit"; "legal age"; atau bentuk Indonesia (usia/umur/berusia ... 18/21, "18 tahun", "delapan belas tahun").
      String.raw`\b${AGE_NUMBER}[^?]{0,25}\b(?:years?\s+(?:of age|old)|yrs?\s+old|or older|and (?:older|over))|\b(?:at least|over|above|older than|minimum age(?: of)?)\s+(?:the age of\s+)?${AGE_NUMBER}|\bage (?:of majority|requirement|limit)\b|\blegal age\b|\b(?:usia|umur|berusia)\b[^?]{0,40}\b(?:18|21|delapan belas)\b|\b(?:18|delapan belas)\s*tahun\b`,
      // Flag `i`: huruf besar kecil tidak dibedakan.
      'i',
    ),
  ],
  // Aturan 3: pasangan untuk `national_id`.
  [
    // Kelas national_id: NIK, KTP, NPWP, nomor induk kependudukan, kartu tanda penduduk, national ID/identity, ID card/number, social security, SSN, tax ID, nomor identitas. Label bertuliskan "(sesuai KTP)" sudah dibersihkan lebih dulu oleh `NAME_AS_ON_ID` di classifyPersonalFact.
    'national_id',
    // Regex: kata NIK, KTP, NPWP, "nomor induk kependudukan", "kartu tanda penduduk", national ID/identity, ID/identity card/number, social security, SSN, tax ID/identification, "nomor identitas". Flag `i`.
    /\bnik\b|\bktp\b|\bnpwp\b|nomor induk kependudukan|kartu tanda penduduk|\bnational (?:id|identity)\b|\b(?:id|identity) (?:card|number)\b|\bsocial security\b|\bssn\b|\btax (?:id|identification)\b|nomor identitas|no\.?\s*identitas/i,
  ],
  // Aturan 4: pasangan untuk `employee_referral`.
  [
    // Kelas employee_referral: kata referred/recommended/endorsed/nominated berdekatan dengan karyawan, pimpinan, manajer, direktur, kolega, atau anggota tim (dua arah urutan kata); "do you know anyone ... works/employed"; teman atau keluarga yang bekerja di perusahaan; dan bentuk Indonesia (direkomendasikan, rekomendasi karyawan/pimpinan/atasan, referensi karyawan/pimpinan).
    'employee_referral',
    // Regex dua arah: kata referred/referral/recommended/endorsed/nominated berdekatan dengan employee/leader/executive/manager/director/officer/board/colleague/staff/team member (atau urutan sebaliknya); "do you know anyone ... works/employed"; teman atau keluarga yang bekerja di perusahaan; serta bentuk Indonesia (direkomendasikan, rekomendasi karyawan/pimpinan, referensi karyawan).
    /\b(?:referr(?:ed|al)|recommended|endorsed|nominated)\b[^?]{0,60}\b(?:employee|leader|leadership|executive|manager|director|officer|board|colleague|staff|team member)\b|\b(?:employee|leader|leadership|executive|manager|director|officer|staff)\b[^?]{0,40}\b(?:referr(?:ed|al)|recommend\w*)\b|\bdo you know\b[^?]{0,40}\b(?:anyone|someone)\b[^?]{0,40}\b(?:works?|working|employed)\b|\b(?:friends?|family|acquaintances?)\b[^?]{0,40}\b(?:work(?:s|ing)?|employed)\b[^?]{0,20}\b(?:at|for|with)\b|direkomendasikan|rekomendasi\s+(?:karyawan|pimpinan|atasan)|\breferensi\s+(?:karyawan|pimpinan)/i,
  ],
  // Aturan 5: pasangan untuk `product_usage`.
  [
    // Kelas product_usage: apakah pengguna adalah pengguna atau pelanggan produk perusahaan ("have you used our product/app/exchange/wallet", "existing customer", "pengguna ... produk"). Ada penjaga lookahead negatif `(?![^?]*\b(?:experience|familiar\w*|skills?|...)\b)`: bila pertanyaan menyebut pengalaman, keterampilan, bahasa, framework, atau tools, itu pertanyaan keahlian ("Do you have experience using React?") dan BUKAN pemakaian produk.
    'product_usage',
    // Regex: "do/did/have/are/were you" + use/using/user/customer/subscriber/member + product/service/platform/app/exchange/wallet/website, atau "existing/current customer/user", atau bentuk Indonesia. Lookahead negatif `(?![^?]*\b(?:experience|...)\b)` membuang pertanyaan keahlian ("Do you have experience using React?").
    /\b(?:do|did|have|are|were)\s+you\b(?![^?]*\b(?:experience|familiar\w*|skills?|proficien\w*|knowledge|languages?|frameworks?|tools?|technolog\w+|stack|librar\w+)\b)[^?]{0,40}\b(?:use[ds]?|using|been using|an? (?:existing |current )?(?:user|customer|subscriber|member))\b[^?]{0,50}\b(?:products?|services?|platform|apps?|application|exchange|wallet|website)\b|\b(?:existing|current)\s+(?:customer|user)\b|\b(?:pengguna|pelanggan|nasabah)\b[^?]{0,40}\b(?:produk|layanan|aplikasi|platform)\b|\bmenggunakan\b[^?]{0,40}\b(?:produk|layanan|aplikasi)\b[^?]{0,30}\b(?:kami|perusahaan)\b/i,
  ],
  // Aturan 6: pasangan untuk `office_attendance`.
  [
    // Kelas office_attendance. Pola dimulai dengan penjaga `^(?![^?]*\bexperience\b)`: bila kata "experience" muncul sebelum tanda tanya pertama, pertanyaan dilewati (itu pertanyaan pengalaman). Sesudahnya `.*?` (lazy) mencari salah satu cabang: kerja/hadir/komuter + office/onsite/in-person; onsite/in-office + required/willing/days; "in/at/from the office" + days/per week; hybrid work/schedule/model; willing/able/comfortable + hybrid; relocat*; WFO/WFH; dan bentuk Indonesia (hadir/bekerja/masuk/datang ... kantor; bersedia/sanggup/bisa/mau ... kantor/onsite/hybrid/ditempatkan/penempatan).
    'office_attendance',
    // Regex: dimulai penjaga "bukan pertanyaan pengalaman" (`^(?![^?]*\bexperience\b)`), lalu `.*?` mencari cabang: kerja/hadir/komuter di office/onsite/in-person; onsite wajib atau bersedia; "in/at/from the office" + hari; hybrid; relocate; WFO/WFH; dan bentuk Indonesia (hadir, bekerja, penempatan, bersedia di kantor). Flag `i`.
    /^(?![^?]*\bexperience\b).*?(?:\b(?:work|working|be|being|come|coming|commute|attend|report)\b[^?]{0,40}\b(?:(?:from )?(?:the |our |an )?office|on[- ]?site|in[- ]person|in[- ]office)\b|\b(?:on[- ]?site|in[- ]office|in[- ]person)\b[^?]{0,40}\b(?:required|requirement|expectation|days?|comfortable|willing|able|available)\b|\b(?:in|at|from)\s+(?:the|our)\s+office\b[^?]{0,40}\b(?:days?|times?|per|a week|weekly|required|willing|able)\b|\bhybrid\s+(?:work|working|schedule|arrangement|model|setup|environment|role|position)\b|\b(?:willing|able|open|prepared|comfortable)\b[^?]{0,30}\bhybrid\b|\brelocat\w+|\bwfo\b|\bwfh\b|\b(?:hadir|bekerja|masuk|datang)\b[^?]{0,40}\bkantor\b|\b(?:bersedia|sanggup|bisa|mau)\b[^?]{0,60}\b(?:kantor|onsite|on-site|hybrid|wfo|ditempatkan|penempatan)\b)/i,
  ],
  // Aturan 7: pasangan untuk `permanent_residency`.
  [
    // Kelas permanent_residency: "permanent resident/residence/residency", "green card", "PR/SPR status/holder", "Are you a (Singapore) PR?" di akhir kalimat, serta penduduk tetap, izin tinggal tetap, residen tetap.
    // "PR" berdiri sendiri bisa berarti pull request atau public relations, jadi hanya dikenali bersama "status" atau
    // "holder", atau sebagai jawaban "Are you a (Singapore) PR?" di akhir kalimat.
    'permanent_residency',
    // Regex: "permanent residence/resident/residency", "green card", "PR/SPR status/holder", kalimat "Are you a (negara) PR?" di akhir teks (`$`), serta penduduk tetap, izin tinggal tetap, residen tetap.
    /\bpermanent[- ]residen(?:t|ts|ce|cy)\b|\bgreen[- ]?card\b|\b(?:PR|SPR)\s+(?:status|holder)\b|\b(?:are you|you are)\s+(?:currently\s+)?an?\s+(?:[a-z]+\s+)?(?:PR|SPR)\s*[?.]?\s*$|penduduk tetap|izin tinggal tetap|residen tetap/i,
  ],
  // Aturan 8: pasangan untuk `competing_offers`.
  [
    // Kelas competing_offers: "offer deadline", tenggat dekat kata offer, "other/another/competing/outstanding/pending (job) offer", "offers from another ...", "do you have/hold/received any offer", dan bentuk Indonesia (penawaran kerja lain, tenggat penawaran).
    // "offer" saja tidak cukup (mis. "what we offer"): harus tenggat tawaran, tawaran lain atau pesaing, atau "do you have an offer".
    'competing_offers',
    // Regex: "offer deadline", tenggat berdekatan dengan offer, "other/another/competing/outstanding/pending offer", "offer from another ...", "have/hold/received any offer", serta bentuk Indonesia (penawaran kerja lain, tenggat penawaran). Kata `offer` sendirian tidak cukup.
    /\boffers?\s+deadlines?\b|\bdeadlines?\b[^?]{0,30}\boffers?\b|\b(?:other|another|competing|outstanding|pending)\s+(?:job\s+|employment\s+)?offers?\b|\boffers?\s+(?:from|with)\s+(?:another|other|any other|competing)\b|\b(?:have|has|hold|holding|received|got|gotten)\s+(?:any\s+|an?\s+)?(?:(?:job|employment|written|other|another)\s+)*offers?\b|\bpenawaran\s+(?:kerja\s+)?(?:lain|dari perusahaan lain)\b|\btenggat\w*\s+(?:penawaran|offering)\b/i,
  ],
  // Aturan 9: pasangan untuk `consent`.
  [
    // Kelas consent: note-taker (notetaker AI), "consent to/for ..." KECUALI bila pertanyaan menyebut kebijakan privasi, syarat dan ketentuan, atau pemrosesan data (lookahead negatif), kata persetujuan (consent, agree, permission, willing, allow, opt-in) yang satu pertanyaan dengan kata recorded/recording/transcription, dan bentuk Indonesia (setuju/bersedia/izin/persetujuan ... direkam/rekaman).
    // Persetujuan yang jadi keputusan pengguna: notetaker AI, perekaman, dan "consent to ..." selain kebijakan privasi, syarat, atau
    // pemrosesan data wajib (kotak persetujuan itu sudah ditangani jalur persetujuan planner dan worker).
    'consent',
    // Regex: note-taker; "consent to/for" KECUALI memuat kebijakan privasi, syarat, atau pemrosesan data (lookahead negatif); kata izin/setuju/bersedia/allow/opt-in satu pertanyaan dengan recorded/recording/transcription; serta bentuk Indonesia (setuju/bersedia/izin/persetujuan ... direkam/rekaman).
    /\bnote[- ]?takers?\b|\bconsent(?:s|ed|ing)?\s+(?:to|for)\b(?![^?]*\b(?:privacy (?:policy|notice|statement)|terms|data processing|processing of (?:my|your|the) (?:personal )?(?:data|information)|syarat|ketentuan|kebijakan privasi)\b)|^(?=.*\b(?:consent|agree|permission|comfortable|okay|willing|allow|authori[sz]e|opt[- ]in)\w*\b).*\b(?:recorded|recordings?|transcri(?:be|bed|bing|ption)s?)\b|\b(?:setuju|bersedia|izin|persetujuan)\b[^?]{0,40}\b(?:direkam|rekaman|perekaman)\b|\bdirekam\b/i,
  ],
  // Aturan 10: pasangan untuk `final_internship`.
  [
    // Kelas final_internship: "is/will this be your final/last internship", "final/last internship ... before/prior to ... graduation", dan "magang terakhir/akhir ... sebelum/lulus".
    // Hanya pertanyaan "apakah ini magang terakhirmu"; "Describe your last internship" boleh dijawab dari profil.
    'final_internship',
    // Regex: "is/will this be your final/last internship", "final/last internship ... before/prior to ... graduation" (dua urutan), dan "magang terakhir/akhir ... sebelum/lulus". "Describe your last internship" tidak cocok.
    /\b(?:is|will)\s+this\s+(?:be\s+)?(?:your|the)\s+(?:final|last)\s+internship\b|\b(?:final|last)\s+internship\b[^?]{0,30}\b(?:before|prior to)\b[^?]{0,20}\bgraduat\w+|\b(?:before|prior to)\b[^?]{0,20}\bgraduat\w+[^?]{0,40}\b(?:final|last)\s+internship\b|\bmagang\s+(?:terakhir|akhir)\b[^?]{0,40}\b(?:sebelum|lulus)\b/i,
  ],
  // Aturan 11: pasangan untuk `self_rating` (BEKU, lihat penanda STATUS di bawah).
  [
    // Kelas self_rating: penilaian kemahiran diri. Cocok untuk "seberapa mahir/fasih/lancar ...", "tingkat kemahiran/keahlian/kefasihan", "level/degree of proficiency/expertise/fluency", "proficiency level/in/with/at", "how proficient/fluent/skilled ... are you", "rate your (own) skills/proficiency", dan "your skill/proficiency level". Pertanyaan pengalaman ("Describe your experience with SQL") tidak cocok. Bagian ini berstatus BEKU (lihat penanda STATUS UAT-021 tepat di bawah komentar ini).
    // STATUS UAT-021: SELESAI | unit+integrasi LOLOS (tests/personal-fact-questions.test.ts, tests/extension-planner-self-rating.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (Dealls Metrodata QA Internship 10.20 WIB: kartu menanyakan 4 kemahiran, jawaban Hans terkirim, Congrats priority candidate, bukti vault 51) | BEKU: jangan ubah
    // Penilaian kemahiran diri ("Seberapa mahir keahlian Anda dalam SQL?", Dealls Metrodata 3 Des 2026) adalah klaim
    // pengguna. Dulu dijawab model ("Mahir / Fasih"). Pertanyaan pengalaman ("Describe your experience with SQL") tidak ikut.
    'self_rating',
    // Regex: "seberapa mahir/fasih/lancar/ahli/menguasai/paham/baik", "tingkat kemahiran/keahlian/penguasaan/kefasihan/kemampuan", "level/degree of proficiency/expertise/fluency/competence/skill", "proficiency level/in/with/at", "how proficient/fluent/skilled ... are you", "rate your (own) skills/proficiency/knowledge/level", dan "your skill/proficiency level".
    /\bseberapa\s+(?:mahir|fasih|lancar|ahli|menguasai|paham|baik)\b|\btingkat\s+(?:kemahiran|keahlian|penguasaan|kefasihan|kemampuan)\b|\b(?:level|degree)\s+of\s+(?:proficiency|expertise|fluency|competenc\w+|skill)\b|\bproficiency\s+(?:level|in|with|at)\b|\bhow\s+(?:proficient|fluent|skilled|experienced|good|comfortable|confident)\s+are\s+you\b|\brate\s+your\s+(?:own\s+)?(?:skills?|proficiency|knowledge|level|expertise|fluency|abilit\w+)\b|\byour\s+(?:skill|proficiency|fluency|expertise)\s+level\b/i,
  ],
  // Aturan 12: pasangan untuk `demographics` (versi lebih luas dari aturan frontend).
  [
    // Kelas demographics tambahan: istilah yang belum ada di aturan frontend (hispanic, latino, transgender, LGBTQ, non-binary, EEO, equal employment/opportunity, self-identify, protected class/veteran, military service, armed forces, diversity survey, gender identity, warna kulit, suku bangsa, identitas gender).
    'demographics',
    // Regex: hispanic, handicap, latin(o/x/a/e), transgender, LGBTQ, non-binary, EEO, equal employment/opportunity, self-identify, protected class/group/veteran, military service/status, armed forces, diversity survey/question/data, gender identity, warna kulit, suku bangsa, identitas gender.
    /\bhispanic\b|\bhandicap\w*|\blatin[oxae]s?\b|\btransgender\b|\blgbtq\w*|\bnon[- ]binary\b|\beeo\b|\bequal (?:employment|opportunity)\b|\bself[- ]identif\w+|\bprotected (?:class|group|veteran)\b|\bmilitary (?:service|status)\b|\barmed forces\b|\bdiversity (?:survey|question\w*|data)\b|\bgender identity\b|\bwarna kulit\b|\bsuku bangsa\b|\bidentitas gender\b/i,
  ],
]

/**
 * reasonOf: mengambil kalimat alasan untuk kelas apa pun.
 *
 * Operator `in` memeriksa apakah nama kelas adalah kunci di EXTRA_PERSONAL_FACT_REASON. Bila ya, alasan diambil dari sana; bila tidak, kelas itu pasti salah satu kelas bawaan sehingga diambil dari PERSONAL_FACT_REASON. `as ExtraPersonalFactCategory` dan `as PersonalFactCategory` adalah type assertion: meyakinkan TypeScript tentang tipe yang sudah pasti dari hasil pemeriksaan `in`.
 */
const reasonOf = (category: NeedsUserCategory): string =>
  // Kalau kelas ini ada di tabel alasan tambahan (operator `in` memeriksa kunci objek)...
  category in EXTRA_PERSONAL_FACT_REASON
    // ...ambil alasannya dari `EXTRA_PERSONAL_FACT_REASON` (`as` meyakinkan TypeScript bahwa kuncinya kelas tambahan).
    ? EXTRA_PERSONAL_FACT_REASON[category as ExtraPersonalFactCategory]
    // ...kalau tidak, ambil dari `PERSONAL_FACT_REASON` bawaan frontend.
    : PERSONAL_FACT_REASON[category as PersonalFactCategory]

/**
 * classifyPersonalFact: menentukan apakah sebuah pertanyaan formulir hanya boleh dijawab pengguna.
 *
 * Parameter:
 *   - label: teks pertanyaan (bentuk apa pun; bukan string dianggap kosong).
 *   - options: daftar pilihan jawaban (opsional).
 * Nilai kembali: `{ category, reason }` bila pertanyaan hanya bisa dijawab pengguna sendiri, atau `null` bila AI boleh menjawabnya dari profil.
 *
 * Langkah kerja:
 *   1. Bersihkan label: buang keterangan "(sesuai KTP)" di ujung (NAME_AS_ON_ID).
 *   2. Coba aturan frontend (`personalFactCategory`, menguji label dan pilihan). Bila cocok, kembalikan kelas dan alasannya.
 *   3. Ratakan spasi label; bila kosong, `null`.
 *   4. Coba EXTRA_RULES berurutan pada label saja (pilihan jawaban tidak dipakai karena sering berisi kata umum). Yang pertama cocok dikembalikan bersama alasannya.
 *   5. Tidak ada yang cocok: `null`.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: urutan "aturan frontend dulu, tambahan sesudahnya" menjaga perilaku lama tidak berubah; memindahkan aturan tambahan ke depan bisa mengubah kelas yang dilaporkan untuk label yang cocok keduanya. Menghapus langkah 1 membuat "Nama lengkap (sesuai KTP)" dikenali sebagai pertanyaan nomor identitas dan dikosongkan, padahal itu pertanyaan nama.
 */
/**
 * Kelas dan alasan bila pertanyaan formulir hanya bisa dijawab pengguna sendiri, atau null bila AI boleh
 * menjawabnya dari profil. Aturan frontend dipakai lebih dulu (label dan pilihannya), lalu aturan tambahan
 * (label saja, karena pilihan jawaban sering berisi kata umum).
 */
export function classifyPersonalFact(label: unknown, options?: unknown): PersonalFactVerdict | null {
  // Label dibersihkan dari keterangan "(sesuai KTP)" bila berbentuk string; `replace(regex, '')` mengganti bagian yang cocok dengan string kosong.
  const text = typeof label === 'string' ? label.replace(NAME_AS_ON_ID, '') : ''
  // Panggil klasifikator bawaan frontend dulu (`personalFactCategory`, dari personal-fact-questions.ts) pada label yang sudah dibersihkan, plus pilihan jawaban; hasilnya kelas atau null.
  const base = personalFactCategory(text, options)
  // Aturan bawaan (dari frontend) menang lebih dulu. Hasil kelas bawaan memakai alasan dari PERSONAL_FACT_REASON.
  if (base) return { category: base, reason: PERSONAL_FACT_REASON[base] }
  // Siapkan teks uji aturan tambahan: spasi ganda diratakan dan dipangkas. Aturan tambahan sengaja hanya menguji label, bukan pilihan jawaban.
  const haystack = text.replace(/\s+/g, ' ').trim()
  // Label kosong: tidak ada yang bisa diklasifikasi, kembalikan null (AI boleh menangani).
  if (!haystack) return null
  // Loop atas pasangan `[kelas, regex]` (destructuring). Kelas pertama yang cocok langsung dikembalikan dengan alasan dari `reasonOf`; urutan tabel menentukan pemenang.
  for (const [category, re] of EXTRA_RULES) if (re.test(haystack)) return { category, reason: reasonOf(category) }
  // Tidak ada aturan yang cocok: null berarti pertanyaan ini boleh dijawab AI dari profil.
  return null
}
