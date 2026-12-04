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

export type DataConsentSkipReason = 'not_data_consent' | 'marketing' | 'future_use' | 'third_party' | 'truth_declaration' | 'terms' | 'sensitive'

export type DataConsentVerdict = { autoCheck: true } | { autoCheck: false; reason: DataConsentSkipReason }

const norm = (text: unknown): string =>
  String(text ?? '')
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()

/** Dokumen privasi perusahaan perekrut atau ATS: pemberitahuan, kebijakan, atau pernyataan privasi. */
const PRIVACY_DOC_RE =
  /\b(?:privacy\s+(?:notice|policy|statement)|recruitment\s+privacy|data\s+protection\s+(?:notice|policy)|kebijakan\s+privasi|pemberitahuan\s+privasi|pernyataan\s+privasi|(?:kebijakan|pemberitahuan)\s+(?:pelindungan|perlindungan)\s+data)\b/

/**
 * Pemrosesan data pribadi oleh pengendali atau pemroses data (bahasa baku GDPR dan UU PDP): "processing of your personal data",
 * "processing and using my personal data" (Workable Amartha), "data controller" (SmartRecruiters), "pemrosesan data pribadi".
 */
const PROCESSING_RE =
  /\b(?:data\s+(?:controller|processor|processing)|(?:process\w*|collect\w*|us(?:e|ing)|stor\w*|handl\w*)(?:\s+(?:and|or)\s+\w+){0,2}\s+(?:of\s+)?(?:my|your|the)\s+personal\s+(?:data|information)|pemrosesan\s+data|pengolahan\s+data|pengumpulan\s+data|memproses\s+data\s+pribadi|mengolah\s+data\s+pribadi|gdpr)\b/

const MARKETING_RE =
  /\b(?:newsletters?|promo(?:tions?|tional)?|marketing|advertis\w*|subscribe[sd]?|subscriptions?|langganan|penawaran|buletin|job\s+alerts?|info\s+lowongan|(?:updates?|communications?|emails?)\s+(?:about|on|regarding))\b/

const FUTURE_USE_RE =
  /\b(?:talent\s+(?:community|pool|network)|future\s+(?:job|jobs|position|positions|opportunit\w*|vacanc\w*|role|roles|opening|openings|employment|recruit\w*)|other\s+(?:job|jobs|position|positions|opportunit\w*|vacanc\w*|role|roles|opening|openings)|similar\s+(?:job|jobs|position|positions|role|roles)|stay\s+in\s+touch|keep\s+(?:my|your|me)|retain\w*|retention|(?:contact|reach|notify|inform)\s+(?:me|you)|di\s+masa\s+(?:depan|mendatang)|lowongan\s+lain|posisi\s+lain|simpan\s+data|menyimpan\s+data)\b/

const THIRD_PARTY_RE =
  /\b(?:third[\s-]?part(?:y|ies)|pihak\s+ketiga|share[sd]?|sharing|partners?|mitra|affiliates?|subsidiar(?:y|ies)|dibagikan|membagikan|berbagi)\b/

const TRUTH_RE =
  /\b(?:certif\w*|true|accurate|correct|truthful|genuine|authentic|benar|akurat|jujur|keaslian|sesuai\s+fakta|best\s+of\s+my\s+knowledge|under\s+penalty)\b/

/** Syarat atau ketentuan umum. Kotak gabungan dengan kebijakan privasi juga tidak dicentang otomatis. */
const TERMS_RE = /\b(?:terms|conditions|syarat|ketentuan|user\s+agreement|code\s+of\s+conduct|non[\s-]?compete|arbitration)\b/

const SENSITIVE_RE =
  /\b(?:sensitive|special\s+categor\w*|biometric|health|medical|ethnic\w*|racial|religio\w*|political|criminal|background\s+checks?|sensitif|kesehatan|agama|etnis|pidana)\b/

/**
 * Menilai teks satu kotak persetujuan (label, judul grup, teks bantu, dan pilihan radio, digabung). `autoCheck: true` hanya bila teksnya
 * jelas persetujuan pemrosesan data pribadi atau pemberitahuan privasi perekrut, dan tidak menyentuh satu pun hal yang dikecualikan.
 */
export function dataProcessingConsentVerdict(text: unknown): DataConsentVerdict {
  const t = norm(text)
  if (!t) return { autoCheck: false, reason: 'not_data_consent' }
  // Pengecualian dulu: satu kata terlarang menggugurkan kotak, walau sisanya persetujuan data yang sah.
  if (MARKETING_RE.test(t)) return { autoCheck: false, reason: 'marketing' }
  if (FUTURE_USE_RE.test(t)) return { autoCheck: false, reason: 'future_use' }
  if (THIRD_PARTY_RE.test(t)) return { autoCheck: false, reason: 'third_party' }
  if (TRUTH_RE.test(t)) return { autoCheck: false, reason: 'truth_declaration' }
  if (SENSITIVE_RE.test(t)) return { autoCheck: false, reason: 'sensitive' }
  if (TERMS_RE.test(t)) return { autoCheck: false, reason: 'terms' }
  if (!(PRIVACY_DOC_RE.test(t) || PROCESSING_RE.test(t))) return { autoCheck: false, reason: 'not_data_consent' }
  return { autoCheck: true }
}

/** Penanda pada aksi isian dan pada `autoConsents` hasil rencana: kartu Persetujuan menampilkan "dicentang otomatis: persetujuan pemrosesan data". */
export const AUTO_CONSENT_KIND = 'data_processing' as const
export type AutoConsentKind = typeof AUTO_CONSENT_KIND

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
const OPTION_NEGATION_RE = /\b(?:tidak|tak|bukan|belum|jangan|menolak|no|not|never|disagree|decline|don'?t|do not)\b/i
const isYesOption = (o: string): boolean => OPTION_YES_RE.test(o.trim()) && !OPTION_NEGATION_RE.test(o)

export function isAutoCheckedConsentQuestion(question: unknown): boolean {
  if (!question || typeof question !== 'object') return false
  const q = question as Record<string, unknown>
  if (q.reason !== 'consent' || q.required === false) return false
  const options = Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string' && o.trim() !== '').map((o) => o.trim()) : []
  // Bentuk yang sama dengan `autoConsentValue`: kotak centang, radio satu pilihan, atau radio/dropdown dua pilihan dengan tepat satu pilihan setuju.
  const yesNoPair = options.length === 2 && options.filter(isYesOption).length === 1
  if (q.kind === 'radio') {
    if (options.length !== 1 && !yesNoPair) return false
  } else if (q.kind === 'select') {
    if (!yesNoPair) return false
  } else if (q.kind !== 'check') {
    return false
  }
  const text = [q.label, q.context, ...options].filter((t) => typeof t === 'string' && t !== '').join(' ')
  return dataProcessingConsentVerdict(text).autoCheck
}
