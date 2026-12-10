/**
 * personal-fact-questions.ts (SALINAN): berkas ini BUKAN sumber aslinya.
 *
 * Sumber asli ada di applify-smart-job-applications/supabase/functions/_shared/personal-fact-questions.ts. Blok catatan
 * "SALINAN. Asal: ..." di bawah menjelaskan cara menyalinnya. Penjelasan lengkap (peran file, posisi di alur Applify,
 * isi tiap fungsi, pertanyaan penguji) ada di komentar sesudah baris penanda salinan: isi sesudah penanda itu sama
 * persis dengan berkas sumber, dijaga tes backend/tests/personal-fact-questions.test.ts. Salinan di
 * backend/services/personal-fact-questions.ts dan worker/src/lib/personal-fact-questions.ts sama persis satu sama lain
 * (byte demi byte), dijaga worker/tests/personal-fact-questions.test.ts.
 * Jangan menyunting komentar atau kode di bawah penanda di sini; ubah di berkas sumber lalu salin ke dua tempat.
 */
// SALINAN. Asal: applify-smart-job-applications/supabase/functions/_shared/personal-fact-questions.ts
// (repositori frontend, commit c59c1f6). Isi di bawah penanda disalin apa adanya, tanpa perubahan perilaku.
// Ubah di frontend dulu, lalu salin ulang ke dua tempat ini sekaligus:
//   backend/services/personal-fact-questions.ts
//   worker/src/lib/personal-fact-questions.ts
// Tes worker (tests/personal-fact-questions.test.ts) memeriksa kedua salinan sama persis. Tes backend memeriksa isi di
// bawah penanda sama dengan berkas frontend bila repositori frontend ada di samping backend.
// Pelengkap lokal yang tidak ada di frontend (usia, pemakaian produk, NIK atau KTP, hadir di kantor, rujukan karyawan):
// personal-fact-extras.ts.
// ---- salinan dimulai di bawah baris ini ----
/**
 * personal-fact-questions.ts: pengenal pertanyaan formulir yang HANYA boleh dijawab pengguna sendiri (kewarganegaraan, visa, riwayat hukum, dan sejenisnya).
 *
 * PERAN FILE
 * Saat Applify menjawab pertanyaan formulir lowongan memakai AI, ada jenis pertanyaan yang tidak boleh dijawab model karena berupa pernyataan tentang dunia nyata yang berakibat hukum atau penilaian: kewarganegaraan, izin kerja atau visa, kebutuhan sponsor visa, kerabat pejabat, riwayat bekerja di perusahaan itu, dari mana lowongan ditemukan, kesanggupan durasi magang, riwayat hukum, dan data demografis. File ini mengenali pertanyaan seperti itu dari LABEL-nya (bahasa Inggris dan Indonesia) memakai regex, tanpa memanggil model. Pembuat jawaban lalu mengosongkan kolomnya dan menandai kartunya "Perlu dicek" supaya pengguna yang mengisi. Fungsinya murni: tanpa impor, tanpa jaringan, tanpa database.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Selain tes, file ini dipakai LANGSUNG hanya oleh file pelengkapnya: services/personal-fact-extras.ts (backend) dan src/lib/personal-fact-extras.ts (worker) mengimpor `personalFactCategory` dan `PERSONAL_FACT_REASON`, lalu menambah kelas lain (usia, NIK, dan sebagainya) dalam `classifyPersonalFact`.
 * - `classifyPersonalFact` dipanggil backend/api/routes/ai.ts, services/ai-pipeline.service.ts, services/extension-planner.ts, services/form-autofill.service.ts, dan di worker oleh personalFactGuard.ts serta googleForms.ts.
 * - Di repositori frontend, berdasarkan pencarian impor saat komentar ini ditulis, berkas ini baru diimpor oleh tes (tests/edgeClaimGuard.test.ts); Edge Function generate-application hanya menulis surat, sehingga kelas ini dipakai di sana lewat aturan prompt (lihat komentar lama di bawah).
 * - Berkas ini tidak memanggil file lain.
 *
 * SALINAN (TIGA TEMPAT)
 *   1. applify-smart-job-applications/supabase/functions/_shared/personal-fact-questions.ts   (SUMBER ASLI; ubah di sini dulu)
 *   2. backend/services/personal-fact-questions.ts   (blok catatan "SALINAN. Asal: ..." di atas, lalu penanda, lalu isi yang sama persis dengan sumber)
 *   3. worker/src/lib/personal-fact-questions.ts   (byte demi byte sama dengan salinan backend)
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: Edge Function (Deno di server Supabase), backend (Fastify di Railway), dan worker (Playwright, repositori sendiri) dideploy terpisah dan tidak bisa mengimpor berkas dari folder proyek lain. Tes yang menjaga: backend/tests/personal-fact-questions.test.ts (isi sesudah penanda salinan harus sama persis dengan berkas sumber ini, dan blok catatan di atas penanda harus memuat kalimat "SALINAN. Asal: ..."), worker/tests/personal-fact-questions.test.ts (salinan worker sama persis dengan backend). Karena itu komentar yang ditulis di berkas sumber ini ikut terbawa ke dua salinan.
 *
 * ANALOGI LARAVEL
 * Mirip sebuah middleware/Rule yang mencegat input tertentu: bila label pertanyaan cocok dengan salah satu pola, permintaan "dibelokkan" ke pengguna dan tidak diteruskan ke controller AI. Tabel RULES serupa daftar pola route: dicocokkan berurutan, yang pertama cocok menang.
 *
 * DAFTAR ISI
 * - PersonalFactCategory: sembilan kelas fakta pribadi.
 * - NEEDS_CHECK_LABEL: teks label kartu ("Perlu dicek").
 * - PERSONAL_FACT_REASON: penjelasan ke pengguna per kelas.
 * - RULES: tabel pasangan [kelas, regex].
 * - personalFactCategory: label (dan pilihan) menjadi kelas atau null.
 * - QuestionLike, splitPersonalFactQuestions: memisahkan daftar pertanyaan menjadi yang boleh dijawab AI dan yang harus dijawab pengguna.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa memakai regex dan bukan meminta model memutuskan? Putusan harus deterministik, murah, dan tidak bisa "berhalusinasi". Jawaban karangan untuk "apakah Anda warga negara X" lebih berbahaya daripada kolom kosong, jadi daftar kelasnya dikunci di kode.
 * 2. Kenapa urutan RULES penting? Pencarian berhenti di kelas pertama yang cocok. `sponsorship` ditaruh sebelum `work_authorization` karena kata "visa" dimiliki keduanya, tetapi "sponsor visa" harus jatuh ke kelas sponsor.
 * 3. Apa arti "[^?]{0,40}" di dalam regex? "Paling banyak 40 karakter bukan tanda tanya": menjaga dua kata kunci tetap berada dalam satu pertanyaan dan tidak melompati batas kalimat tanya.
 * 4. Apa yang terjadi bila label tidak cocok dengan pola mana pun? `personalFactCategory` mengembalikan `null`, artinya pertanyaan itu boleh dijawab AI dari profil.
 */

// Pertanyaan formulir yang hanya bisa dijawab pengguna sendiri.
//
// Temuan E2E production 27 November 2026: AI menjawab pertanyaan formulir lowongan dengan fakta pribadi yang tidak ada
// di profil. Kewarganegaraan, izin kerja atau visa, kerabat pejabat, riwayat bekerja di perusahaan itu, dari mana
// lowongan ditemukan, dan kesanggupan mengikuti durasi magang adalah pernyataan tentang dunia nyata yang berakibat hukum
// atau penilaian. Jawaban karangan di sini lebih berbahaya daripada kolom kosong. Berkas ini mengenali pertanyaan
// seperti itu dari labelnya (Inggris dan Indonesia), supaya pembuat jawaban tidak memanggil model, menandai kartunya
// "Perlu dicek", dan menyerahkan jawabannya ke pengguna.
//
// Edge Function generate-application hanya menulis surat lamaran, jadi di repositori ini kelasnya dipakai prompt surat
// (EXPERIENCE_CLAIM_RULES melarang menyebut fakta ini). Pembuat jawaban formulir ada di backend
// (services/ai-pipeline.service.ts) dan worker, repositori terpisah: berkas ini disalin ke sana lalu dipakai sebelum
// memanggil model. Fungsi murni, tanpa impor, jalan di Deno, Node, dan peramban.

/**
 * PersonalFactCategory: sembilan kelas fakta pribadi. Tipe gabungan literal string (union): TypeScript hanya menerima salah satu dari sembilan nilai ini, sehingga salah ketik nama kelas ketahuan saat kompilasi.
 *
 *   - citizenship: kewarganegaraan, paspor.
 *   - work_authorization: izin kerja, visa.
 *   - sponsorship: kebutuhan sponsor visa.
 *   - government_relative: kerabat pejabat atau pegawai pemerintah, benturan kepentingan.
 *   - prior_employment: pernah bekerja, magang, atau melamar di perusahaan ini.
 *   - job_source: dari mana lowongan ini diketahui.
 *   - internship_availability: kesanggupan durasi, jadwal, tanggal mulai, relokasi.
 *   - criminal_record: riwayat hukum.
 *   - demographics: jenis kelamin, ras, agama, status pernikahan, disabilitas, dan sejenisnya.
 */
export type PersonalFactCategory =
  | 'citizenship' // kewarganegaraan atau kebangsaan
  | 'work_authorization' // izin kerja atau visa kerja
  | 'sponsorship' // butuh sponsor visa atau tidak
  | 'government_relative' // hubungan keluarga dengan pejabat atau pegawai pemerintah
  | 'prior_employment' // pernah bekerja, magang, atau melamar di perusahaan ini
  | 'job_source' // dari mana pelamar tahu lowongan
  | 'internship_availability' // kesanggupan durasi, jadwal, atau tanggal mulai magang
  | 'criminal_record' // catatan kriminal atau riwayat hukum
  | 'demographics' // data demografis (gender, agama, suku, dan sebagainya)

/**
 * NEEDS_CHECK_LABEL: teks label "Perlu dicek" untuk jawaban yang harus diperiksa atau diisi sendiri oleh pengguna.
 *
 * Catatan jujur: berdasarkan pencarian impor saat komentar ini ditulis, konstanta ini hanya dipakai oleh tes (backend/tests dan worker/tests). Halaman UI frontend punya konstanta bernama sama di src/lib/needsCheck.ts, dan itulah yang dipakai tampilan kartu.
 *
 * Kalau diubah: yang terdampak hanya tes yang mengimpornya; teks yang dilihat pengguna di UI ditentukan oleh needsCheck.ts, bukan oleh baris ini.
 */
export const NEEDS_CHECK_LABEL = 'Perlu dicek'

/**
 * PERSONAL_FACT_REASON: alasan singkat (bahasa Indonesia, untuk pengguna) per kelas, ditampilkan bersama kartu "Perlu dicek".
 *
 * `Record<PersonalFactCategory, string>` berarti objek yang WAJIB punya kunci untuk kesembilan kelas, masing-masing bernilai string. Bila ada kelas baru ditambahkan ke PersonalFactCategory tetapi lupa diberi alasan di sini, TypeScript menolak kompilasi.
 */
/** Penjelasan ke pengguna, per kelas. */
export const PERSONAL_FACT_REASON: Record<PersonalFactCategory, string> = {
  citizenship: 'Kewarganegaraan hanya kamu yang tahu.', // pesan untuk pertanyaan kewarganegaraan
  work_authorization: 'Izin kerja atau visa hanya kamu yang tahu.', // pesan untuk pertanyaan izin kerja atau visa
  sponsorship: 'Kebutuhan sponsor visa hanya kamu yang tahu.', // pesan untuk pertanyaan sponsor visa
  government_relative: 'Hubungan dengan pejabat atau pegawai pemerintah hanya kamu yang tahu.', // pesan untuk pertanyaan hubungan dengan pejabat
  prior_employment: 'Riwayat bekerja di perusahaan ini hanya kamu yang tahu.', // pesan untuk pertanyaan riwayat bekerja di perusahaan
  job_source: 'Dari mana kamu menemukan lowongan ini hanya kamu yang tahu.', // pesan untuk pertanyaan sumber informasi lowongan
  internship_availability: 'Kesanggupan mengikuti durasi dan jadwal ini hanya kamu yang bisa memastikan.', // pesan untuk pertanyaan kesanggupan durasi dan jadwal
  criminal_record: 'Riwayat hukum hanya kamu yang tahu.', // pesan untuk pertanyaan riwayat hukum
  demographics: 'Data demografis bersifat pribadi dan boleh tidak dijawab.', // pesan untuk pertanyaan demografis (boleh tidak dijawab)
}

/**
 * RULES: tabel aturan pencocokan. Tiap elemen adalah pasangan (tuple) `[kelas, regex]`; tipenya `Array<[PersonalFactCategory, RegExp]>`.
 *
 * Urutan penting: `personalFactCategory` mencoba dari atas dan berhenti di yang pertama cocok.
 *
 * Cara membaca regex: `\b` = batas kata; `(?:a|b)` = salah satu tanpa menangkap; `\w*` = sisa huruf kata; `[^?]{0,40}` = paling banyak 40 karakter selain tanda tanya (menjaga dua kata kunci tetap dalam satu pertanyaan); `\s*` = nol atau lebih spasi; flag `i` di ujung = tidak membedakan huruf besar kecil. Semuanya berpasangan Inggris-Indonesia (mis. "citizenship" dan "kewarganegaraan").
 *
 * Ringkasan pola per kelas:
 *   - sponsorship: butuh/require/need ... sponsor, kata "sponsorship", "sponsor (a) visa", "memerlukan/butuh sponsor".
 *   - work_authorization: authorized/eligible/permitted/allowed/right to work, work authorization/permit/eligibility, kata "visa", "izin kerja/bekerja", kitas, kitap, immigration, izin tinggal.
 *   - citizenship: citizen(ship), nationality, "national of", warga negara, kewarganegaraan, kebangsaan, passport, paspor.
 *   - government_relative: kerabat/keluarga/spouse yang disebut bersama pejabat, pegawai negeri, ASN, PNS, BUMN, TNI, Polri, pemerintah; juga "conflict of interest", "politically exposed", "hubungan keluarga".
 *   - prior_employment: pernah (previously/ever/formerly) bekerja, magang, atau melamar di perusahaan; "current or former employee"; "pernah bekerja/magang/melamar"; "mantan karyawan".
 *   - job_source: "how did you hear/find ...", "where did you hear ...", "source of application/referral", referral, "tahu lowongan", "dari mana ... lowongan", "sumber informasi".
 *   - internship_availability: availability/able/commit + durasi, minggu, bulan, start date, notice period, willing to relocate, sanggup, bersedia + magang/durasi/relokasi, tanggal mulai.
 *   - criminal_record: criminal, convicted/conviction, felony, background check, catatan kriminal, SKCK, pernah dihukum, terpidana.
 *   - demographics: gender, sex, race, ethnicity, veteran, disability, religion, sexual orientation, marital status, pronouns, jenis kelamin, suku, agama, status pernikahan/perkawinan, disabilitas, difabel.
 *
 * Kalau diubah: menambah kata ke satu regex memperluas pertanyaan yang diblokir dari AI (aman tetapi lebih banyak kartu "Perlu dicek"); pola yang terlalu longgar (mis. kata "sex" tanpa batas kata) menahan pertanyaan biasa. Mengubah urutan baris mengubah kelas yang dilaporkan untuk label yang cocok dengan dua pola. Tes personal-fact-questions di backend dan worker memuat contoh label yang harus dikenali dan yang tidak.
 */
const RULES: Array<[PersonalFactCategory, RegExp]> = [
  // Aturan 1, `sponsorship`: pasangan `[kelas, regex]` dalam satu baris. Regex: "require/need ... sponsor", kata sponsorship, "sponsor (a) visa", "memerlukan sponsor", "butuh sponsor". Aturan dicoba dari atas ke bawah dan yang pertama cocok menang, jadi kalimat "sponsor visa" dikenali sebagai `sponsorship` lebih dulu daripada `work_authorization` (yang juga memuat kata visa).
  ['sponsorship', /\b(?:require|need|needs)\b[^?]{0,40}\bsponsor\w*|\bsponsorship\b|\bsponsor(?:ing)?\s+(?:a\s+)?visa|sponsor visa|sponsorship visa|memerlukan sponsor|butuh sponsor/i],
  // Aturan 2: pasangan `[kelas, regex]` untuk izin kerja.
  [
    'work_authorization', // kelas hasil: work_authorization
    // Regex: authorized/eligible/permitted/allowed/right to work, work authorization/permit/eligibility, kata visa, "izin kerja/bekerja", kitas, kitap, immigration, izin tinggal. Flag `i` = huruf besar kecil tidak dibedakan.
    /\b(?:legally\s+)?(?:authori[sz]ed|eligible|permitted|allowed|right)\s+to\s+work|work\s+(?:authori[sz]ation|permit|eligibility)|\bvisa\b|\bright to work\b|izin\s+(?:kerja|bekerja)|surat izin kerja|\bkitas\b|\bkitap\b|\bimmigration\b|izin tinggal/i,
  ],
  // Aturan 3: pasangan untuk kewarganegaraan.
  [
    'citizenship', // kelas hasil: citizenship
    // Regex: citizen/citizenship, nationality, "national of", warga negara, kewarganegaraan, kebangsaan, passport, paspor.
    /\bcitizen(?:ship)?\b|\bnationality\b|\bnational of\b|warga\s*negara|kewarganegaraan|kebangsaan|\bpassport\b|\bpaspor\b/i,
  ],
  // Aturan 4: pasangan untuk hubungan dengan pejabat.
  [
    'government_relative', // kelas hasil: government_relative
    // Regex: kerabat/keluarga/pasangan (relative, family member, spouse) yang disebut bersama pejabat, pegawai negeri, ASN, PNS, BUMN, TNI, Polri, atau pemerintah (urutan kata dua arah); juga "conflict of interest", "politically exposed", "hubungan keluarga".
    /\b(?:relative|relatives|family member|family members|spouse|immediate family)\b[^?]{0,80}\b(?:government|public official|official|politician|civil servant|state[- ]owned|soe|military|police)|\b(?:government|public|political)\b[^?]{0,40}\b(?:official|employee|servant|officer)\b[^?]{0,60}\b(?:relative|related|family)|\bconflict of interest\b|\bpolitically exposed\b|kerabat|saudara[^?]{0,60}\b(?:pejabat|pegawai negeri|asn|pns|bumn|tni|polri|pemerintah)|keluarga[^?]{0,60}\b(?:pejabat|pegawai negeri|asn|pns|bumn|tni|polri|pemerintah)|hubungan keluarga/i,
  ],
  // Aturan 5: pasangan untuk riwayat bekerja di perusahaan.
  [
    'prior_employment', // kelas hasil: prior_employment
    // Regex: previously/ever/before/formerly + worked/employed/interned/applied + for/at/with/here/us/this; "current or former employee", "past employee", "have you ever worked/applied"; bentuk Indonesia ("pernah bekerja/magang/melamar", "karyawan sebelumnya/lama", "mantan karyawan").
    /\b(?:previously|ever|before|formerly)\b[^?]{0,40}\b(?:work(?:ed)?|employ(?:ed|ment)|intern(?:ed)?|appl(?:y|ied))\b[^?]{0,40}\b(?:for|at|with|here|company|us|this)\b|\bcurrent(?:ly)? (?:or former )?employee\b|\bformer employee\b|\bpast employee\b|\bhave you (?:ever )?(?:worked|applied)\b|pernah\s+(?:bekerja|magang|melamar|bekerja sama)|karyawan\s+(?:saat ini|sebelumnya|lama)|mantan karyawan/i,
  ],
  // Aturan 6: pasangan untuk sumber informasi lowongan.
  [
    'job_source', // kelas hasil: job_source
    // Regex: "how did you hear/find/learn/come across", "where did you hear/find/see", "source of application/referral", "heard about", "referred/referral by/from", serta bentuk Indonesia ("tahu lowongan", "dari mana ... lowongan", "sumber informasi/lowongan").
    /\bhow did you (?:hear|find|learn|come across)\b|\bwhere did you (?:hear|find|see)\b|\bsource of (?:application|referral)\b|\bhow (?:you )?heard about\b|\breferr(?:ed|al)\b[^?]{0,30}\b(?:by|from|source)\b|\bhear(?:d)? about (?:this|us|the)\b|tahu\s+(?:lowongan|informasi|info)|mengetahui\s+(?:lowongan|informasi)|dari mana[^?]{0,40}(?:lowongan|informasi|info|mengetahui|tahu)|sumber\s+(?:informasi|lowongan)/i,
  ],
  // Aturan 7: pasangan untuk kesanggupan magang.
  [
    'internship_availability', // kelas hasil: internship_availability
    // Regex: available/able/commit/"can you" + internship/weeks/months/duration/full-time/start date/semester; "internship duration/dates/schedule"; "start date", "notice period", "earliest start", "willing to relocate"; bentuk Indonesia (sanggup, bersedia + magang/durasi/relokasi, durasi magang, periode magang, tanggal mulai, masa pemberitahuan).
    /\b(?:available|availability|able|commit|committed|commitment|can you)\b[^?]{0,80}\b(?:internship|intern|weeks?|months?|duration|full[- ]time|start date|summer|semester|period)\b|\binternship\b[^?]{0,60}\b(?:duration|period|dates|schedule|weeks?|months?)\b|\bstart date\b|\bnotice period\b|\bearliest\b[^?]{0,20}\bstart\b|\bwilling to relocate\b|\bsanggup\b|\bbersedia\b[^?]{0,80}\b(?:magang|durasi|bulan|minggu|penuh waktu|full[- ]time|ditempatkan|relokasi|pindah)\b|\bdurasi magang\b|\bperiode magang\b|\btanggal mulai\b|\bmasa pemberitahuan\b/i,
  ],
  // Aturan 8: pasangan untuk catatan kriminal.
  [
    'criminal_record', // kelas hasil: criminal_record
    // Regex: criminal, convicted/conviction, felony, background check, "catatan kriminal", SKCK, "pernah dihukum", terpidana.
    /\bcriminal\b|\bconvict(?:ed|ion)\b|\bfelony\b|\bbackground check\b|catatan kriminal|\bskck\b|pernah dihukum|terpidana/i,
  ],
  // Aturan 9: pasangan untuk data demografis; aturan terakhir yang dicoba.
  [
    'demographics', // kelas hasil: demographics
    // Regex: gender, sex, race, ethnicity, veteran, disability, religion, sexual orientation, marital status, pronouns, "jenis kelamin", suku, agama, status pernikahan/perkawinan, disabilitas, difabel.
    /\b(?:gender|sex|race|ethnicity|ethnic|veteran|disability|disabled|religion|sexual orientation|marital status|pronouns?)\b|jenis kelamin|\bsuku\b|\bagama\b|status pernikahan|status perkawinan|disabilitas|difabel/i,
  ],
]

/**
 * personalFactCategory: menentukan kelas fakta pribadi dari label pertanyaan (dan pilihan jawabannya).
 *
 * Parameter:
 *   - label: teks pertanyaan (bentuk apa pun; bukan string dianggap kosong).
 *   - options: daftar pilihan (radio/dropdown), opsional; hanya elemen string yang dipakai.
 * Nilai kembali: PersonalFactCategory, atau `null` bila AI boleh menjawabnya dari profil.
 *
 * Langkah kerja:
 *   1. Kumpulkan label dan semua pilihan string ke satu larik, gabung dengan spasi, ratakan spasi, `trim()`.
 *   2. Bila hasilnya kosong: `null`.
 *   3. Jalankan RULES berurutan; kelas pertama yang regex-nya cocok dikembalikan.
 *   4. Tidak ada yang cocok: `null`.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: pilihan jawaban ikut dicocokkan (bukan hanya label), sehingga pertanyaan yang labelnya samar tetapi pilihannya jelas (mis. "Yes, I need sponsorship") tetap tertangkap. Bila bagian pilihan dihapus, kasus seperti itu lolos ke AI.
 */
/** Kelas fakta pribadi dari label pertanyaan (dan pilihannya), atau null bila AI boleh menjawabnya dari profil. */
export function personalFactCategory(label: unknown, options?: unknown): PersonalFactCategory | null {
  // `parts` dimulai dengan label bila string (jika bukan, string kosong). Baris berikutnya menambahkan setiap pilihan yang bertipe string. Gabungan semuanya disebut `haystack` (tumpukan jerami tempat regex mencari).
  const parts = [typeof label === 'string' ? label : '']
  // Dua `if` dan satu `for` tanpa kurung kurawal: bila `options` larik, lewati tiap elemen dan masukkan hanya yang string.
  if (Array.isArray(options)) for (const o of options) if (typeof o === 'string') parts.push(o)
  // Gabungkan label dan semua pilihan menjadi satu teks (`join(' ')`), ratakan spasi ganda (`\s+` jadi satu spasi), lalu pangkas tepinya (`trim`).
  const haystack = parts.join(' ').replace(/\s+/g, ' ').trim()
  // Teks kosong: tidak ada yang bisa diklasifikasi, kembalikan null (artinya AI boleh menjawab).
  if (!haystack) return null
  // Destructuring pasangan `[category, re]` dari tiap elemen RULES. Karena `return` di dalam loop, kelas pertama yang cocok langsung dikembalikan; urutan RULES menentukan pemenang.
  for (const [category, re] of RULES) if (re.test(haystack)) return category
  // Tidak ada regex yang cocok: null.
  return null
}

/**
 * QuestionLike: bentuk minimal sebuah pertanyaan yang bisa diperiksa: punya `label` dan `options` opsional (`unknown`, karena asalnya data formulir). Objek pertanyaan sungguhan boleh punya kolom lain; `splitPersonalFactQuestions` mengembalikannya utuh.
 */
export interface QuestionLike {
  // Teks label pertanyaan; `unknown` karena datang dari ekstraksi halaman dan tidak dijamin string.
  label?: unknown
  // Pilihan jawaban (radio, dropdown); `unknown` karena bisa tidak ada atau bukan larik string.
  options?: unknown
}

/**
 * splitPersonalFactQuestions: memisahkan daftar pertanyaan menjadi dua kelompok.
 *
 * Generik `<T extends QuestionLike>`: T adalah tipe pertanyaan apa pun asal punya bentuk QuestionLike; hasilnya mempertahankan tipe T sehingga pemanggil tidak kehilangan kolom lain. `readonly T[]` berarti larik masukan tidak diubah.
 *
 * Parameter: `questions` daftar pertanyaan.
 * Nilai kembali: `{ answerable, needsUser }`.
 *   - answerable: pertanyaan yang boleh dijawab AI.
 *   - needsUser: pertanyaan fakta pribadi, masing-masing `{ question, category, reason }` dengan alasan dari PERSONAL_FACT_REASON, supaya kartu bisa menandainya "Perlu dicek".
 *
 * Langkah kerja: untuk tiap pertanyaan panggil `personalFactCategory(q?.label, q?.options)`; bila ada kelas, masukkan ke `needsUser`, bila tidak ke `answerable`.
 *
 * Efek samping: tidak ada (larik baru dibuat; masukan tidak diubah).
 *
 * Catatan jujur: berdasarkan pencarian impor saat komentar ini ditulis, fungsi ini hanya dipanggil oleh tes. Alur produksi memutuskan per pertanyaan lewat `classifyPersonalFact` (personal-fact-extras.ts), yang memakai `personalFactCategory` di atas.
 *
 * Kalau diubah: bila pertanyaan dengan kelas dimasukkan ke `answerable`, pemanggil akan membiarkan AI menjawab fakta pribadi, persis masalah yang ditemukan pada E2E 27 November 2026.
 */
/**
 * Pertanyaan yang tidak boleh dijawab AI: dikembalikan dengan kelas dan alasannya, supaya kartu menandainya
 * "Perlu dicek". Pertanyaan lain tidak ikut.
 */
export function splitPersonalFactQuestions<T extends QuestionLike>(
  // Daftar pertanyaan yang akan dipilah (`readonly`: fungsi tidak mengubah daftarnya).
  questions: readonly T[],
// Hasil: `answerable` (boleh dijawab AI) dan `needsUser` (hanya pengguna; tiap elemen membawa pertanyaan, kelas, dan alasan).
): { answerable: T[]; needsUser: Array<{ question: T; category: PersonalFactCategory; reason: string }> } {
  // Wadah pertanyaan yang boleh dijawab AI, awalnya kosong.
  const answerable: T[] = []
  // Wadah pertanyaan yang hanya boleh dijawab pengguna, beserta kelas dan alasan.
  const needsUser: Array<{ question: T; category: PersonalFactCategory; reason: string }> = []
  // Periksa setiap pertanyaan satu per satu.
  for (const q of questions) {
    // `q?.label`: optional chaining; bila elemen `q` sendiri null atau undefined, hasilnya undefined dan tidak melempar galat.
    const category = personalFactCategory(q?.label, q?.options)
    // Kalau terklasifikasi (kelasnya tidak null), masukkan ke `needsUser` dengan alasan dari `PERSONAL_FACT_REASON`.
    if (category) needsUser.push({ question: q, category, reason: PERSONAL_FACT_REASON[category] })
    // Kalau tidak, pertanyaan boleh dijawab AI: masukkan ke `answerable`.
    else answerable.push(q)
  }
  // Kembalikan kedua daftar sekaligus sebagai satu objek.
  return { answerable, needsUser }
}
