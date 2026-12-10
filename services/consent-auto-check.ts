/**
 * consent-auto-check.ts: aturan "kotak persetujuan mana yang boleh dicentang otomatis oleh Applify" (REQ-065).
 *
 * PERAN FILE
 * Banyak formulir lowongan punya kotak wajib "Saya menyetujui pemrosesan data pribadi saya" yang menahan otomasi. File ini menilai TEKS sebuah kotak (label, judul grup, teks bantu, pilihan radio) dan memutuskan apakah aman dicentang otomatis. Aturannya sengaja sangat sempit: hanya persetujuan pemrosesan data pribadi atau pemberitahuan privasi perekrut/ATS yang lolos. Pemasaran, penyimpanan untuk lowongan lain, berbagi ke pihak ketiga, pernyataan "data saya benar", syarat dan ketentuan, dan data sensitif TIDAK pernah dicentang otomatis; kotaknya tetap menjadi pertanyaan untuk pengguna. Fungsinya murni: tanpa impor, tanpa jaringan, tanpa database.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: services/extension-planner.ts memakai `dataProcessingConsentVerdict` dan `AUTO_CONSENT_KIND` saat menyusun rencana isian formulir untuk ekstensi (jalur kirim manual).
 * - Worker: worker/src/lib/consentGate.ts memakai `dataProcessingConsentVerdict` saat Playwright mengisi formulir (jalur otomatis).
 * - Frontend: src/lib/agentEvidence.ts memakai `isAutoCheckedConsentQuestion` agar pertanyaan persetujuan lama di log percobaan tidak ditampilkan sebagai pertanyaan yang menahan kartu Persetujuan ("Lengkapi semua jawaban dulu").
 * - Berkas ini tidak memanggil file lain.
 *
 * SALINAN (TIGA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/consent-auto-check.ts   (sumber kebenaran)
 *   2. worker/src/lib/consentAutoCheck.ts
 *   3. applify-smart-job-applications/src/lib/consentAutoCheck.ts
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend (Fastify), worker (Playwright), dan frontend (React/Vite) adalah tiga proyek yang dideploy terpisah dan tidak bisa mengimpor berkas dari folder proyek lain. Agar satu aturan dipakai di semua tempat, berkasnya dibuat tanpa impor lalu disalin persis. Tes yang menjaga: backend/tests/consent-auto-check-req065.test.ts dan consent-auto-check-uat058.test.ts (perilaku), worker/tests/consent-gate.test.ts dan applify-smart-job-applications/tests/uat058ConsentQuestion.test.ts (kesamaan byte dengan backend). Ubah di backend lalu salin ke dua tempat lain. Berkas ini juga berstatus BEKU (lihat penanda STATUS di bawah): jangan diubah kecuali tugasnya memang menyebut file ini.
 *
 * ANALOGI LARAVEL
 * Mirip sebuah `Rule` validasi kustom yang menerima teks dan mengembalikan "lolos" atau "tolak beserta alasannya", dengan daftar kata terlarang yang dicek lebih dulu (daftar hitam), lalu syarat wajib (daftar putih).
 *
 * DAFTAR ISI
 * - DataConsentSkipReason, DataConsentVerdict: tipe alasan penolakan dan bentuk putusan.
 * - norm: normalisasi teks sebelum dicocokkan.
 * - PRIVACY_DOC_RE, PROCESSING_RE: pola yang HARUS ada (daftar putih).
 * - MARKETING_RE, FUTURE_USE_RE, THIRD_PARTY_RE, TRUTH_RE, SENSITIVE_RE, TERMS_RE: pola yang membatalkan (daftar hitam).
 * - dataProcessingConsentVerdict: putusan utama untuk satu teks kotak.
 * - AUTO_CONSENT_KIND, AutoConsentKind: penanda jenis persetujuan otomatis.
 * - OPTION_YES_RE, OPTION_NEGATION_RE, isYesOption, isAutoCheckedConsentQuestion: penilai pertanyaan persetujuan yang tercatat di log lama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa pengecualian dicek lebih dulu daripada pola persetujuan data? Karena satu kata terlarang cukup untuk menggugurkan kotak, walau sisanya terdengar seperti persetujuan data yang sah (mis. "Saya setuju data saya diproses dan dibagikan ke mitra"). Prinsipnya aman-dulu: bila ragu, jangan dicentang dan tanyakan ke pengguna.
 * 2. Kenapa "Terms and Privacy Policy" gabungan tidak dicentang? Menyetujui syarat dan ketentuan adalah komitmen hukum yang tidak boleh dibuat atas nama pengguna tanpa sepengetahuannya; kotak gabungan ikut ditolak karena tidak bisa dipisah.
 * 3. Apa gunanya normalisasi `norm`? Teks formulir bisa memakai huruf lebar penuh, tanda petik melengkung, spasi ganda, atau huruf besar. `norm` menyeragamkannya agar regex yang ditulis dengan huruf kecil dan tanda petik lurus tetap cocok.
 * 4. Kenapa ada dua fungsi, `dataProcessingConsentVerdict` dan `isAutoCheckedConsentQuestion`? Yang pertama menilai TEKS (dipakai perencana dan worker saat mengisi). Yang kedua menilai satu pertanyaan yang sudah tercatat di log lama (dengan jenis kontrol dan opsinya) agar layar tidak lagi menahan kartu Persetujuan karena pertanyaan yang sekarang dicentang sendiri.
 */

// STATUS REQ-065: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (SmartRecruiters Cermati.com Software Engineer In Test Automation Testing, persetujuan fe7a8dd2 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * REQ-065: persetujuan pemrosesan data pribadi yang WAJIB untuk mengirim lamaran dicentang otomatis, karena kotak ini menahan otomasi
 * dan tidak punya isi selain izin teknis agar perusahaan perekrut atau ATS-nya memproses lamaran. Keputusan Hans, 4 Desember 2026.
 * Pengguna uji diberi tahu bahwa Applify mencentang kotak ini.
 *
 * Batas keras. Hanya persetujuan terhadap pemrosesan data pribadi atau pemberitahuan atau kebijakan privasi perusahaan perekrut atau ATS
 * yang dicentang. Yang TIDAK pernah dicentang otomatis (tetap pertanyaan `consent` untuk pengguna, atau dibiarkan bila opsional):
 *   - opt-in pemasaran, buletin, promosi, komunitas talenta, pemberitahuan lowongan lain, atau penyimpanan data untuk lowongan masa depan;
 *   - berbagi data dengan pihak ketiga, mitra, atau afiliasi;
 *   - pernyataan kebenaran data ("I certify the information is true");
 *   - syarat dan ketentuan yang bukan soal privasi, termasuk kotak gabungan "Terms and Privacy Policy";
 *   - persetujuan data sensitif (kesehatan, etnis, agama, biometrik, latar belakang pidana);
 *   - kotak yang tidak wajib, dan kotak yang pengguna jawab sendiri (termasuk jawaban "tidak").
 * Mesin ini hanya menilai TEKS kotak. Syarat wajib dan jawaban pengguna diperiksa perencana (`extension-planner.ts`).
 */

/**
 * DataConsentSkipReason: alasan sebuah kotak TIDAK dicentang otomatis. Tipe gabungan literal (union): hanya tujuh nilai ini yang sah.
 *
 *   - not_data_consent: teks kosong, atau bukan persetujuan pemrosesan data pribadi.
 *   - marketing: pemasaran, buletin, promosi, langganan, info lowongan.
 *   - future_use: penyimpanan atau penghubungan untuk lowongan masa depan atau lain.
 *   - third_party: berbagi dengan pihak ketiga, mitra, afiliasi.
 *   - truth_declaration: pernyataan kebenaran data.
 *   - terms: syarat dan ketentuan.
 *   - sensitive: data sensitif (kesehatan, etnis, agama, pidana, biometrik, dan sebagainya).
 */
export type DataConsentSkipReason = 'not_data_consent' | 'marketing' | 'future_use' | 'third_party' | 'truth_declaration' | 'terms' | 'sensitive'

/**
 * DataConsentVerdict: bentuk putusan. Union berpenanda (discriminated union): bila `autoCheck` bernilai `true` maka tidak ada `reason`; bila `false` maka `reason` wajib ada. Dengan begitu TypeScript memaksa pemanggil menangani alasan penolakan.
 */
export type DataConsentVerdict = { autoCheck: true } | { autoCheck: false; reason: DataConsentSkipReason }

/**
 * norm: menyeragamkan teks sebelum dicocokkan regex.
 *
 * Langkah kerja: (1) `String(text ?? '')` mengubah null/undefined menjadi teks kosong; (2) `normalize('NFKC')` menyeragamkan bentuk karakter Unicode (mis. huruf lebar penuh menjadi huruf biasa); (3) tanda petik melengkung ‘ ’ dan ʼ menjadi tanda petik lurus; (4) deretan spasi/tab/baris baru menjadi satu spasi; (5) `trim()` dan `toLowerCase()`.
 *
 * Kalau diubah: tanpa `toLowerCase()`, semua regex di bawah (yang tidak memakai flag `i`) berhenti mengenali teks berhuruf besar, sehingga kotak persetujuan asli tidak lagi dicentang otomatis (gagal ke arah aman, tetapi otomasi tertahan).
 */
const norm = (text: unknown): string =>
  // `String(text ?? '')`: ubah masukan apa pun menjadi string; `null` atau `undefined` menjadi string kosong (`??` hanya mengganti null/undefined).
  String(text ?? '')
    // `normalize('NFKC')` menyatukan bentuk huruf yang tampak sama (mis. huruf lebar penuh menjadi huruf biasa), supaya regex tidak terkecoh.
    .normalize('NFKC')
    // Ganti tiga jenis apostrof lengkung dengan apostrof lurus `'` agar pola seperti `don'?t` cocok.
    .replace(/[‘’ʼ]/g, "'")
    // Ratakan semua spasi, tab, dan baris baru (`\s+`) menjadi satu spasi.
    .replace(/\s+/g, ' ')
    // Buang spasi di awal dan akhir teks.
    .trim()
    // Ubah ke huruf kecil; semua regex di bawah mengandalkan teks huruf kecil.
    .toLowerCase()

/**
 * PRIVACY_DOC_RE: pola dokumen privasi perekrut atau ATS (daftar putih tingkat 1).
 *
 * `\b` = batas kata; `(?:a|b)` = salah satu alternatif tanpa menangkap; `\s+` = satu atau lebih spasi. Cocok untuk: "privacy notice/policy/statement", "recruitment privacy", "data protection notice/policy", "kebijakan/pemberitahuan/pernyataan privasi", dan "kebijakan/pemberitahuan pelindungan (atau perlindungan) data". Dipakai pada teks yang sudah huruf kecil (`norm`), sehingga tidak butuh flag `i`.
 */
/** Dokumen privasi perusahaan perekrut atau ATS: pemberitahuan, kebijakan, atau pernyataan privasi. */
const PRIVACY_DOC_RE =
  // Pola: kata kebijakan atau pemberitahuan privasi (`privacy notice/policy/statement`, `recruitment privacy`, `data protection notice/policy`) atau padanan Indonesianya (`kebijakan/pemberitahuan/pernyataan privasi`, `kebijakan pelindungan data`). `\b` = batas kata, `(?:...)` = grup tanpa menangkap, `|` = atau.
  /\b(?:privacy\s+(?:notice|policy|statement)|recruitment\s+privacy|data\s+protection\s+(?:notice|policy)|kebijakan\s+privasi|pemberitahuan\s+privasi|pernyataan\s+privasi|(?:kebijakan|pemberitahuan)\s+(?:pelindungan|perlindungan)\s+data)\b/

/**
 * PROCESSING_RE: pola pernyataan pemrosesan data pribadi (daftar putih tingkat 2), bahasa baku GDPR dan UU PDP.
 *
 * Alternatif: (a) "data controller/processor/processing"; (b) kata kerja pemrosesan (process*, collect*, use/using, stor*, handl*) + paling banyak dua kata sambung "and/or X" (`(?:\s+(?:and|or)\s+\w+){0,2}`) + "of" opsional + my/your/the + "personal data/information"; (c) istilah Indonesia: pemrosesan data, pengolahan data, pengumpulan data, memproses/mengolah data pribadi; (d) "gdpr". Contoh yang cocok: "processing and using my personal data".
 */
/**
 * Pemrosesan data pribadi oleh pengendali atau pemroses data (bahasa baku GDPR dan UU PDP): "processing of your personal data",
 * "processing and using my personal data" (Workable Amartha), "data controller" (SmartRecruiters), "pemrosesan data pribadi".
 */
const PROCESSING_RE =
  // Pola: istilah pemrosesan data (`data controller/processor/processing`), atau kata kerja proses/kumpul/pakai/simpan/tangani diikuti hingga dua kata sambung `and/or X`, lalu "my/your/the personal data/information"; juga padanan Indonesia (`pemrosesan data`, `pengolahan data`, `memproses data pribadi`) dan `gdpr`.
  /\b(?:data\s+(?:controller|processor|processing)|(?:process\w*|collect\w*|us(?:e|ing)|stor\w*|handl\w*)(?:\s+(?:and|or)\s+\w+){0,2}\s+(?:of\s+)?(?:my|your|the)\s+personal\s+(?:data|information)|pemrosesan\s+data|pengolahan\s+data|pengumpulan\s+data|memproses\s+data\s+pribadi|mengolah\s+data\s+pribadi|gdpr)\b/

/**
 * MARKETING_RE: pola pemasaran (pengecualian). Newsletter, promosi, marketing, iklan (advertis*), berlangganan (subscribe/langganan), penawaran, buletin, job alert, info lowongan, serta "updates/communications/emails about/on/regarding". Cocok satu saja = kotak tidak dicentang (reason marketing).
 */
const MARKETING_RE =
  // Pola pemasaran: newsletter, promo, marketing, iklan, langganan (`subscribe`), `langganan`, `penawaran`, `buletin`, `job alert`, `info lowongan`, atau "updates/communications/emails about/on/regarding".
  /\b(?:newsletters?|promo(?:tions?|tional)?|marketing|advertis\w*|subscribe[sd]?|subscriptions?|langganan|penawaran|buletin|job\s+alerts?|info\s+lowongan|(?:updates?|communications?|emails?)\s+(?:about|on|regarding))\b/

/**
 * FUTURE_USE_RE: pola penggunaan data untuk masa depan atau lowongan lain (pengecualian): talent community/pool/network, future/other/similar job-position-opportunity-role, stay in touch, keep me/my/your, retain/retention, contact/reach/notify/inform me, "di masa depan/mendatang", "lowongan lain", "posisi lain", "simpan/menyimpan data". Kotak seperti ini meminta izin lebih luas daripada memproses lamaran ini saja.
 */
const FUTURE_USE_RE =
  // Pola penggunaan masa depan: talent community/pool/network, "future ... position/opportunity/role/opening", "other/similar ... position", `stay in touch`, `keep my/your/me`, `retain/retention`, "contact/reach/notify/inform me/you", serta `di masa depan/mendatang`, `lowongan lain`, `posisi lain`, `simpan data`, `menyimpan data`.
  /\b(?:talent\s+(?:community|pool|network)|future\s+(?:job|jobs|position|positions|opportunit\w*|vacanc\w*|role|roles|opening|openings|employment|recruit\w*)|other\s+(?:job|jobs|position|positions|opportunit\w*|vacanc\w*|role|roles|opening|openings)|similar\s+(?:job|jobs|position|positions|role|roles)|stay\s+in\s+touch|keep\s+(?:my|your|me)|retain\w*|retention|(?:contact|reach|notify|inform)\s+(?:me|you)|di\s+masa\s+(?:depan|mendatang)|lowongan\s+lain|posisi\s+lain|simpan\s+data|menyimpan\s+data)\b/

/**
 * THIRD_PARTY_RE: pola berbagi data ke pihak lain (pengecualian): third party/parties, pihak ketiga, share/shared/sharing, partner, mitra, affiliate, subsidiary, dibagikan, membagikan, berbagi.
 */
const THIRD_PARTY_RE =
  // Pola pihak ketiga: `third party/parties`, `pihak ketiga`, `share/shared/sharing`, `partner`, `mitra`, `affiliate`, `subsidiary`, `dibagikan`, `membagikan`, `berbagi`.
  /\b(?:third[\s-]?part(?:y|ies)|pihak\s+ketiga|share[sd]?|sharing|partners?|mitra|affiliates?|subsidiar(?:y|ies)|dibagikan|membagikan|berbagi)\b/

/**
 * TRUTH_RE: pola pernyataan kebenaran (pengecualian): certify/certif*, true, accurate, correct, truthful, genuine, authentic, benar, akurat, jujur, keaslian, "sesuai fakta", "best of my knowledge", "under penalty". Menyatakan "data saya benar" adalah klaim pribadi yang tidak boleh dibuat Applify atas nama pengguna.
 */
const TRUTH_RE =
  // Pola pernyataan kebenaran: `certify` (`certif\w*`), true, accurate, correct, truthful, genuine, authentic, `benar`, `akurat`, `jujur`, `keaslian`, `sesuai fakta`, "best of my knowledge", "under penalty".
  /\b(?:certif\w*|true|accurate|correct|truthful|genuine|authentic|benar|akurat|jujur|keaslian|sesuai\s+fakta|best\s+of\s+my\s+knowledge|under\s+penalty)\b/

/**
 * TERMS_RE: pola syarat dan ketentuan umum (pengecualian): terms, conditions, syarat, ketentuan, user agreement, code of conduct, non-compete, arbitration. Kotak gabungan dengan kebijakan privasi juga gugur.
 */
/** Syarat atau ketentuan umum. Kotak gabungan dengan kebijakan privasi juga tidak dicentang otomatis. */
const TERMS_RE = /\b(?:terms|conditions|syarat|ketentuan|user\s+agreement|code\s+of\s+conduct|non[\s-]?compete|arbitration)\b/

/**
 * SENSITIVE_RE: pola data sensitif (pengecualian): sensitive, special categor*, biometric, health, medical, ethnic*, racial, religio*, political, criminal, background check, sensitif, kesehatan, agama, etnis, pidana. `\w*` pada akhir kata berarti "huruf apa saja sesudahnya".
 */
const SENSITIVE_RE =
  // Pola data sensitif: sensitive, special category, biometric, health, medical, ethnic, racial, religion, political, criminal, background check, `sensitif`, `kesehatan`, `agama`, `etnis`, `pidana`.
  /\b(?:sensitive|special\s+categor\w*|biometric|health|medical|ethnic\w*|racial|religio\w*|political|criminal|background\s+checks?|sensitif|kesehatan|agama|etnis|pidana)\b/

/**
 * dataProcessingConsentVerdict: menilai teks satu kotak persetujuan.
 *
 * Parameter: `text` teks kotak (label, judul grup, teks bantu, dan pilihan radio, digabung; bentuk apa pun, dinormalkan di dalam).
 * Nilai kembali: `{ autoCheck: true }` bila aman dicentang, atau `{ autoCheck: false, reason }` dengan salah satu DataConsentSkipReason.
 *
 * Langkah kerja:
 *   1. Normalkan teks (`norm`); kosong = `not_data_consent`.
 *   2. Cek pengecualian berurutan: pemasaran, masa depan, pihak ketiga, kebenaran, sensitif, syarat dan ketentuan. Yang pertama cocok menentukan alasan.
 *   3. Teks harus cocok PRIVACY_DOC_RE atau PROCESSING_RE; bila tidak, `not_data_consent`.
 *   4. Lolos semua = `{ autoCheck: true }`.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: urutan pengecualian hanya memengaruhi ALASAN yang dilaporkan (mis. teks yang memuat "terms" dan "marketing" dilaporkan marketing karena dicek lebih dulu); semua pengecualian tetap menolak. Menghapus satu pengecualian (mis. SENSITIVE_RE) membuat Applify mencentang kotak data kesehatan atau etnis atas nama pengguna; tes consent-auto-check-req065 mengunci kasus ini.
 */
/**
 * Menilai teks satu kotak persetujuan (label, judul grup, teks bantu, dan pilihan radio, digabung). `autoCheck: true` hanya bila teksnya
 * jelas persetujuan pemrosesan data pribadi atau pemberitahuan privasi perekrut, dan tidak menyentuh satu pun hal yang dikecualikan.
 */
export function dataProcessingConsentVerdict(text: unknown): DataConsentVerdict {
  // `t` = teks sudah dinormalkan (huruf kecil, spasi tunggal). Semua `.test(t)` di bawah memakai `t`.
  const t = norm(text)
  // Teks kosong sesudah dinormalkan: bukan persetujuan data, jangan dicentang. `!t` benar untuk string kosong.
  if (!t) return { autoCheck: false, reason: 'not_data_consent' }
  // Pengecualian dulu: satu kata terlarang menggugurkan kotak, walau sisanya persetujuan data yang sah.
  // Rantai `if` berikut adalah daftar hitam: regex `.test(t)` mengembalikan true bila pola ditemukan di mana pun dalam teks (bukan harus seluruh teks).
  if (MARKETING_RE.test(t)) return { autoCheck: false, reason: 'marketing' }
  // Cek "masa depan": menyimpan data untuk lowongan lain adalah keputusan pengguna, jadi tidak dicentang otomatis.
  if (FUTURE_USE_RE.test(t)) return { autoCheck: false, reason: 'future_use' }
  // Cek "pihak ketiga": berbagi data ke pihak lain bukan persetujuan proses lamaran biasa.
  if (THIRD_PARTY_RE.test(t)) return { autoCheck: false, reason: 'third_party' }
  // Cek "pernyataan kebenaran": pengguna sendiri yang menyatakan datanya benar, bukan Applify.
  if (TRUTH_RE.test(t)) return { autoCheck: false, reason: 'truth_declaration' }
  // Cek "data sensitif": data seperti kesehatan atau agama hanya boleh disetujui pengguna.
  if (SENSITIVE_RE.test(t)) return { autoCheck: false, reason: 'sensitive' }
  // Cek "syarat dan ketentuan": setuju pada syarat umum juga keputusan pengguna.
  if (TERMS_RE.test(t)) return { autoCheck: false, reason: 'terms' }
  // Daftar putih: sesudah semua pengecualian lewat, teks tetap harus menyebut dokumen privasi atau pemrosesan data pribadi. Kotak seperti "Saya setuju" saja (tanpa konteks data) tidak dicentang.
  if (!(PRIVACY_DOC_RE.test(t) || PROCESSING_RE.test(t))) return { autoCheck: false, reason: 'not_data_consent' }
  // Lolos semua pengecualian dan cocok daftar putih: kotak ini persetujuan pemrosesan data biasa, aman dicentang otomatis.
  return { autoCheck: true }
}

/**
 * AUTO_CONSENT_KIND: penanda jenis persetujuan otomatis ('data_processing'). `as const` membuat TypeScript memperlakukannya sebagai literal 'data_processing', bukan string biasa, sehingga `AutoConsentKind = typeof AUTO_CONSENT_KIND` bertipe tepat 'data_processing'.
 *
 * Dipakai perencana backend untuk menandai aksi isian dan daftar `autoConsents` pada hasil rencana; kartu Persetujuan menampilkan "dicentang otomatis: persetujuan pemrosesan data". Ekstensi (extension/src/lib/apiClient.ts) mendeklarasikan tipe yang sama secara terpisah.
 */
/** Penanda pada aksi isian dan pada `autoConsents` hasil rencana: kartu Persetujuan menampilkan "dicentang otomatis: persetujuan pemrosesan data". */
export const AUTO_CONSENT_KIND = 'data_processing' as const
// Tipe `AutoConsentKind` diambil dari nilai konstanta di atas (`typeof`), jadi nilainya selalu `'data_processing'`; tidak perlu ditulis dua kali.
export type AutoConsentKind = typeof AUTO_CONSENT_KIND

/**
 * OPTION_YES_RE dan OPTION_NEGATION_RE: pengenal pilihan "setuju".
 *
 * OPTION_YES_RE (flag `i` = abaikan besar kecil huruf), dua alternatif: (a) di awal pilihan: ya, iya, yes, y, ok, oke; atau (b) di awal pilihan: awalan opsional (saya, i, kami, we) lalu kata setuju (setuju, menyetujui, agree, accept, menerima, bersedia, consent). `^` = awal teks.
 * OPTION_NEGATION_RE: kata penyangkal di mana pun dalam pilihan (tidak, tak, bukan, belum, jangan, menolak, no, not, never, disagree, decline, don't, do not). `don'?t` = tanda petik opsional.
 *
 * Fungsi kecil `isYesOption` memadukan keduanya: pilihan dianggap "setuju" bila cocok OPTION_YES_RE dan TIDAK mengandung penyangkal ("I do not agree" ditolak).
 *
 * Kalau diubah: bila penyangkal dilonggarkan, pilihan "Tidak setuju" bisa dianggap pilihan setuju dan pertanyaan lama disembunyikan padahal belum dijawab.
 */
// STATUS UAT-058: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (SmartRecruiters Cermati.com Software Engineer In Test Automation Testing, persetujuan fe7a8dd2 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * UAT-058: pertanyaan persetujuan yang SUDAH tercatat di `application_logs.details.questions` oleh percobaan lama (sebelum REQ-065) tetap
 * menahan kartu Persetujuan ("Lengkapi semua jawaban dulu"), padahal perencana kini mencentangnya sendiri pada isi ulang berikutnya.
 * Fungsi ini menilai satu pertanyaan tercatat dengan aturan yang sama dengan perencana (`dataProcessingConsentVerdict` atas teks kotak
 * dan semua pengecualiannya) dan hanya benar bila perencana pasti mencentangnya: kontrol bernalar `consent` (kotak centang, radio satu
 * pilihan, atau pilihan ya/tidak), wajib, dengan teks persetujuan pemrosesan data atau pemberitahuan privasi. Pertanyaan pemasaran,
 * pihak ketiga, pernyataan kebenaran, syarat dan ketentuan, dan data sensitif tidak pernah benar di sini, jadi tetap ditanyakan.
 * Berkas ini disalin byte demi byte ke frontend (`src/lib/consentAutoCheck.ts`); tes penjaganya memeriksa kesamaannya.
 */
const OPTION_YES_RE = /^(?:ya|iya|yes|y|ok|oke)\b|^(?:(?:saya|i|kami|we)\s+)?(?:setuju|menyetujui|agree|accept|menerima|bersedia|consent)\b/i
// Pola jawaban menolak: tidak, bukan, belum, menolak, no, not, never, disagree, decline, don't, do not. Dipakai untuk membedakan pilihan "Ya" dari "Tidak" pada pasangan opsi.
const OPTION_NEGATION_RE = /\b(?:tidak|tak|bukan|belum|jangan|menolak|no|not|never|disagree|decline|don'?t|do not)\b/i
// `isYesOption`: sebuah pilihan dianggap "ya" bila diawali kata setuju (OPTION_YES_RE) dan tidak memuat kata penolakan. `o.trim()` membuang spasi tepi sebelum dites.
const isYesOption = (o: string): boolean => OPTION_YES_RE.test(o.trim()) && !OPTION_NEGATION_RE.test(o)

/**
 * isAutoCheckedConsentQuestion: apakah sebuah pertanyaan yang SUDAH tercatat di log percobaan lama adalah persetujuan yang sekarang dicentang sendiri oleh perencana.
 *
 * Parameter: `question` objek pertanyaan dari `application_logs.details.questions` (bentuk bebas; `kind`, `reason`, `required`, `label`, `context`, `options`).
 * Nilai kembali: `true` hanya bila perencana pasti mencentangnya; selain itu `false`.
 *
 * Langkah kerja:
 *   1. Bukan objek: false.
 *   2. Harus `reason === 'consent'` dan tidak ditandai opsional (`required === false` berarti opsional: false).
 *   3. Ambil opsi bertipe string yang tidak kosong, dipangkas.
 *   4. Cek bentuk kontrol: kotak centang (`check`) selalu boleh; radio boleh bila hanya satu pilihan atau sepasang ya/tidak dengan tepat satu pilihan setuju; dropdown (`select`) hanya bila sepasang ya/tidak yang sama; jenis lain false.
 *   5. Gabungkan label, konteks, dan opsi menjadi satu teks, lalu serahkan ke `dataProcessingConsentVerdict`. Hasilnya `autoCheck`.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: fungsi ini harus selalu sejalan dengan perencana backend. Jika terlalu longgar, pertanyaan persetujuan yang sebenarnya perlu dijawab pengguna ikut disembunyikan dari layar; jika terlalu ketat, kartu Persetujuan kembali tertahan oleh pertanyaan lama (UAT-058).
 */
export function isAutoCheckedConsentQuestion(question: unknown): boolean {
  // `question` bertipe `unknown`; sesudah pemeriksaan ini TypeScript menyempit ke objek. Pemeriksaan `!question` menangkap null (karena `typeof null === 'object'`).
  if (!question || typeof question !== 'object') return false
  // Type assertion `as`: memperlakukan objek sebagai kamus kunci-string bernilai `unknown`, sehingga setiap kolom diperiksa tipenya sebelum dipakai.
  const q = question as Record<string, unknown>
  // Dua syarat berhenti: alasan kartu bukan `consent`, atau kotak ini tidak wajib (`required === false`). Dalam kedua kasus bukan sasaran centang otomatis.
  if (q.reason !== 'consent' || q.required === false) return false
  // Ambil hanya opsi string tidak kosong. `(o): o is string =>` adalah type predicate: memberi tahu TypeScript bahwa elemen yang lolos filter bertipe string. `.map((o) => o.trim())` memangkas spasi.
  const options = Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string' && o.trim() !== '').map((o) => o.trim()) : []
  // Bentuk yang sama dengan `autoConsentValue`: kotak centang, radio satu pilihan, atau radio/dropdown dua pilihan dengan tepat satu pilihan setuju.
  // Sepasang ya/tidak: tepat dua opsi dan tepat satu di antaranya terbaca sebagai pilihan setuju.
  const yesNoPair = options.length === 2 && options.filter(isYesOption).length === 1
  // Cabang menurut jenis kontrol. radio: lolos bila satu pilihan saja atau sepasang ya/tidak. select: hanya sepasang ya/tidak. check: lolos. Selain itu false.
  if (q.kind === 'radio') {
    // Jenis radio: hanya satu pilihan (satu kotak setuju) atau pasangan ya/tidak yang boleh lolos; selain itu tolak.
    if (options.length !== 1 && !yesNoPair) return false
  } else if (q.kind === 'select') { // Jenis select (dropdown): hanya boleh lolos bila berupa pasangan ya/tidak.
    // Dropdown yang bukan pasangan ya/tidak ditolak, karena pilihan lain tidak bisa ditebak aman atau tidak.
    if (!yesNoPair) return false
  } else if (q.kind !== 'check') { // Selain radio dan select, hanya jenis `check` (kotak centang) yang boleh diteruskan.
    // Jenis kontrol lain (teks, textarea, dan sebagainya) tidak pernah dicentang otomatis.
    return false
  }
  // Gabungkan label, konteks, dan seluruh opsi dengan spasi (spread `...options` menyisipkan elemen opsi satu per satu). `filter` membuang nilai bukan string atau kosong.
  const text = [q.label, q.context, ...options].filter((t) => typeof t === 'string' && t !== '').join(' ')
  // Putusan akhir: serahkan teks gabungan ke `dataProcessingConsentVerdict` dan kembalikan `autoCheck`-nya (true = boleh dicentang otomatis).
  return dataProcessingConsentVerdict(text).autoCheck
}
