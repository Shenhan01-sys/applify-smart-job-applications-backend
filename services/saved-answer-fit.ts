/*
 * =====================================================================================================
 * services/saved-answer-fit.ts  |  PENJAGA KELAYAKAN JAWABAN TERSIMPAN TERHADAP KOLOM FORMULIR
 * =====================================================================================================
 *
 * PERAN FILE
 *   Jawaban tersimpan pengguna (tabel user_form_answers) dulu dipakai apa adanya begitu labelnya cocok. Akibatnya kolom Facebook bisa terisi "N/A", kolom City bisa terisi
 *   headline profil, dan surat minat untuk perusahaan A bisa terkirim ke perusahaan B. File ini berisi fungsi MURNI (tidak menyentuh database, tidak ada efek samping) yang
 *   menjawab satu pertanyaan: "apakah jawaban tersimpan ini layak diketik ke kolom ini?". Bila tidak layak, hasilnya berisi alasan (reason), keterangan (detail), dan apakah
 *   kolomnya sebaiknya dibiarkan kosong (leaveEmpty, berlaku untuk kolom opsional).
 *
 * POSISI DI ALUR APPLIFY
 *   Route yang memakai file ini lewat service lain:
 *     - POST /api/extension/plan-form (api/routes/extension.ts) -> services/extension-planner.ts memanggil savedAnswerFits (jawaban tersimpan di langkah 1 dan token {{saved_answer_N}}),
 *       profileLinkAnswerFits (alamat profil buatan model), dan isSocialNetworkControl.
 *     - PATCH /api/approvals/:id/answers (api/routes/approval.ts) -> services/approval-answer-edit.ts memakai isJobSpecificMotivation untuk mengenali pertanyaan minat yang boleh diedit pengguna.
 *   File ini memanggil services/extension-field-guards.ts (isUrlValue, isUrlishControl). Tes: tests/saved-answer-fit.test.ts, tests/saved-answer-fit-social-uat029.test.ts,
 *   tests/saved-answer-fit-job-aware-uat030.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip class Validation Rule kustom (implements Rule) yang dipanggil sebelum nilai disimpan ke form, atau Form Request dengan metode rules(): tiap aturan menolak nilai yang tidak
 *   cocok untuk kolomnya. Bedanya, di sini yang divalidasi adalah jawaban yang akan diketik ke formulir pihak ketiga, bukan input pengguna ke aplikasi sendiri.
 *
 * DAFTAR ISI
 *   FitControl, SavedAnswerRejection, SavedAnswerFit, FitContext                      tipe
 *   reject(), normalize(), wordCount(), NULL_LIKE_RE, isNullLikeAnswer(), sentenceCount()   pembantu dasar
 *   isProfileLinkControl(), looksLikeWebUrl(), isBareHandle(), PROFILE_SITES, hostOf(), isWrongProfileSite(), isSocialNetworkControl(), canonicalLink()   aturan 2 dan 7: tautan profil
 *   LOCATION_RE, SHORT_IDENTITY_RE                                                    aturan 3 dan 4: kota dan kolom pendek
 *   MOTIVATION_RE, isJobSpecificMotivation()                                          aturan 5: motivasi khusus lowongan
 *   NAME_WORD, NAME_AFTER_CUE, EMPLOYER_CUES, POSSESSIVE_NAME, NOT_A_NAME, nameTokens(), employerMentions(), otherJobMention()   aturan 6: menyebut perusahaan lain
 *   savedAnswerFits(), profileLinkAnswerFits()                                        pintu masuk utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa jawaban tersimpan tidak punya id lowongan, dan apa dampaknya?
 *   J: Tabel user_form_answers hanya menyimpan kunci, label, dan isi. Karena itu surat minat yang ditulis untuk satu perusahaan bisa terpakai ulang di perusahaan lain. Aturan 5 dan 6 menutup celah ini
 *      dengan mengenali pertanyaan motivasi dari labelnya dan mendeteksi nama perusahaan atau peran lain di dalam isi jawaban.
 *   T: Mengapa nilai seperti "N/A" tidak diketik ke kolom?
 *   J: Portal sering memvalidasi bentuk (misalnya wajib berupa URL), sehingga "N/A" membuat lamaran ditolak. Kolom opsional dibiarkan kosong, kolom wajib diteruskan ke langkah berikutnya (ditanyakan ke pengguna).
 *   T: Mengapa alamat profil buatan model ditolak kecuali ada di profil pengguna?
 *   J: Model tidak tahu alamat Facebook atau Instagram pengguna. Yang ia ketik pasti karangan, dan klaim tanpa dasar tidak boleh masuk lamaran. Satu-satunya yang sah adalah alamat yang persis ada di profil atau jawaban tersimpan (profileLinkAnswerFits).
 *   T: Apa arti "gagal ke aman" pada fungsi-fungsi ini?
 *   J: Bila ragu, jawaban ditolak lalu kolom dikosongkan atau ditanyakan ke pengguna. Mengosongkan lebih aman daripada mengirim jawaban yang salah tempat.
 */
// extension-field-guards.ts: isUrlValue (apakah nilai seluruhnya satu URL) dan isUrlishControl (apakah kolom menanyakan URL), dipakai untuk mengenali kolom tautan dan alamat web.
import { isUrlValue, isUrlishControl } from './extension-field-guards.js'

/**
 * Kecocokan jawaban tersimpan (`user_form_answers`) dengan kontrol yang akan diisi.
 *
 * Uji kirim nyata SmartRecruiters 3 Desember 2026 (Grab, Intern [GIP] - Tech Engineering): jawaban tersimpan dipakai apa
 * adanya selama labelnya cocok, tanpa melihat apakah nilainya muat di kontrol itu. Tiga akibatnya:
 *   - UAT-029: kolom Facebook (opsional) terisi "N/A", portal menolak ("Please enter a valid Facebook profile URL.").
 *   - UAT-030: kolom "Let the company know about your interest working there" terisi surat minat untuk lowongan Grab yang lain
 *     (jawaban tersimpan tidak punya id lowongan).
 *   - UAT-031: kolom wajib City terisi headline profil (jawaban tersimpan berlabel "city" salah isi), portal menolak ("City is required").
 *
 * Fungsi di sini murni dan tidak menyentuh basis data: perencana memanggil `savedAnswerFits` sebelum menerima jawaban tersimpan,
 * baik di langkah 1 (label cocok) maupun saat model memilih token `{{saved_answer_N}}`.
 */

/** Bagian kontrol yang dibaca. `SanitizedExtControl` memenuhinya. Semuanya opsional kecuali `kind` dan `label`. */
export interface FitControl {
  // Jenis kontrol formulir: text, textarea, select, radio, checkbox, dan sebagainya
  kind: string
  // Teks label yang tampil di samping kolom
  label: string
  // Judul kelompok kolom (misal legend pada fieldset)
  groupLabel?: string
  // Atribut name pada elemen HTML
  name?: string
  // Atribut id pada elemen HTML
  elementId?: string
  // Teks placeholder di dalam kolom
  placeholder?: string
  // Atribut type pada input (url, tel, email, dan sebagainya)
  inputType?: string
  // Atribut inputmode yang menandakan jenis keyboard
  inputMode?: string
  // Kolom wajib diisi atau tidak
  required?: boolean
  // Daftar pilihan untuk dropdown atau radio. Kosong atau tidak ada = kolom teks bebas. `readonly string[]` = array yang tidak boleh diubah isinya.
  options?: readonly string[]
  // Batas panjang karakter dari atribut maxlength kolom. Kolom dengan maxLength 100 atau kurang dianggap kolom pendek (aturan 4).
  maxLength?: number
  // Kolom pilihan yang bisa diketik dan dicari (combobox)
  searchable?: boolean
  // Peran ARIA pada elemen
  role?: string
  // Judul bagian halaman tempat kolom berada
  sectionHeading?: string
  // Judul kelompok pertanyaan tempat kolom berada
  groupHeading?: string
  // Teks bantuan di bawah kolom
  helperText?: string
  // Pesan kesalahan yang tampil di dekat kolom
  errorText?: string
}

// Union type (satu dari beberapa nilai teks tetap): alasan jawaban tersimpan ditolak. Tiap alasan dijelaskan pada komentar di atas anggotanya.
export type SavedAnswerRejection =
  /** "N/A", "-", "none", kosong: bukan jawaban, tidak pernah diketik. */
  | 'null_like'
  /** Kolom tautan profil (Facebook, LinkedIn, X, website) tetapi nilainya bukan URL. */
  | 'not_a_url'
  /** Kolom kota atau lokasi tetapi nilainya kalimat atau terlalu panjang. */
  | 'not_a_place'
  /** Kolom pendek (nama, telepon, email, kode pos, atau maxLength <= 100) tetapi nilainya lebih dari satu kalimat. */
  | 'too_long_for_short_field'
  /** Teks motivasi atau minat yang khusus untuk satu lowongan: jawaban tersimpan tidak punya id lowongan. */
  | 'job_specific'
  /** Kolom tautan satu situs (Facebook) tetapi nilainya alamat situs lain (LinkedIn): portal menolaknya. */
  | 'wrong_site'
  /** Alamat yang diketik model tidak berasal dari profil atau jawaban tersimpan pengguna: karangan, tidak boleh dipakai. */
  | 'unverified_link'

// Hasil pemeriksaan berupa discriminated union: { ok: true } (layak) atau { ok: false, reason, detail, leaveEmpty } (tidak layak). Pemanggil cukup memeriksa `ok` lebih dulu,
// TypeScript lalu tahu properti reason/detail/leaveEmpty ada pada cabang gagal. leaveEmpty = true berarti kolom opsional sebaiknya dibiarkan kosong, bukan ditanyakan.
export type SavedAnswerFit = { ok: true } | { ok: false; reason: SavedAnswerRejection; detail: string; leaveEmpty: boolean }

/**
 * Konteks lowongan untuk aturan yang sadar lowongan (UAT-030). Semuanya opsional: tanpa `job.company` aturan isi tidak berjalan.
 * `savedLabel` adalah label pertanyaan tempat jawaban tersimpan itu dulu ditulis. `ownOrgs` adalah nama organisasi milik
 * pengguna sendiri (tempat kerja, kampus, penerbit prestasi) yang tidak dihitung sebagai perusahaan tujuan.
 */
export interface FitContext {
  // Lowongan yang sedang dilamar: judul dan perusahaan
  job?: { title?: string | null; company?: string | null } | null
  // Label pertanyaan asal jawaban tersimpan
  savedLabel?: string
  // Nama organisasi milik pengguna sendiri, agar tidak dianggap perusahaan lain
  ownOrgs?: readonly string[]
}

/**
 * Pembuat hasil penolakan agar semua aturan memakai bentuk yang sama.
 * Parameter: reason (alasan), detail (keterangan singkat untuk log), leaveEmpty (bawaan false). Nilai kembali: { ok: false, reason, detail, leaveEmpty }.
 */
const reject = (reason: SavedAnswerRejection, detail: string, leaveEmpty = false): SavedAnswerFit => ({ ok: false, reason, detail, leaveEmpty })

/**
 * Menyeragamkan teks untuk dicocokkan dengan regex: hilangkan aksen, huruf kecil, ganti tanda baca dengan spasi.
 * Parameter: text (nilai apa pun; null/undefined menjadi string kosong). Nilai kembali: teks hanya berisi a-z, 0-9, "@", dan spasi tunggal, tanpa spasi di ujung.
 * Contoh: "Café, Ünit-2" menjadi "cafe unit 2".
 */
const normalize = (text: unknown): string =>
  // Ubah nilai apa pun menjadi teks, nilai kosong menjadi teks kosong
  String(text ?? '')
    // Langkah rantai: (1) normalize('NFKD') memecah huruf beraksen jadi huruf dasar + tanda aksen terpisah ("é" menjadi "e" dan aksen); (2) regex pertama membuang tanda aksen itu
    // (rentang karakter gabung Unicode U+0300 sampai U+036F); (3) huruf kecil; (4) regex /[^a-z0-9@]+/g mengganti setiap deretan karakter selain huruf, angka, dan "@" dengan satu spasi; (5) trim.
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')  // hapus tanda aksen (rentang diakritik Unicode)
    .toLowerCase()  // huruf kecil semua
    .replace(/[^a-z0-9@]+/g, ' ')  // karakter selain huruf, angka, dan @ menjadi spasi
    .trim()  // buang spasi di ujung

/**
 * Jumlah kata: pecah di spasi (regex /\s+/ = satu atau lebih spasi, tab, baris baru), buang potongan kosong (filter(Boolean)), hitung.
 */
const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length

// NULL_LIKE_RE: seluruh teks harus salah satu dari kata berikut (anchor ^ dan $, grup non-capturing (?: ... ) dengan alternatif dipisah "|"): "n/a" dalam berbagai tulisan
// (n[ ./]{0,3}a = huruf n, nol sampai tiga spasi/titik/garis miring, lalu a: "n/a", "n.a", "n a"), nil, nihil, null, undefined, none, not applicable, not available, empty, blank,
// dan padanan Indonesia (tidak ada, tdk ada, tidak berlaku, belum ada, kosong).
/** Nilai yang bukan jawaban. Tanda baca dan huruf besar diabaikan: "N/A.", "n.a", "None", "—", "Tidak ada". */
const NULL_LIKE_RE = /^(?:n[ ./]{0,3}a|nil|nihil|null|undefined|none|not applicable|not available|empty|blank|tidak ada|tdk ada|tidak berlaku|belum ada|kosong)$/

/**
 * Apakah jawaban sebenarnya bukan jawaban ("N/A", "-", "none", "tidak ada", kosong).
 * Parameter: answer (nilai apa pun). Nilai kembali: true bila kosong, hanya tanda baca, atau cocok NULL_LIKE_RE setelah dibersihkan.
 */
export function isNullLikeAnswer(answer: unknown): boolean {
  // Ubah jawaban menjadi teks dan buang spasi di ujung
  const raw = String(answer ?? '').trim()
  // Kosong, atau hanya tanda baca dan garis: "-", "--", "—", "...", "/".
  if (!raw || !/[\p{L}\p{N}]/u.test(raw)) return true
  // Pembersihan sebelum dicocokkan: huruf kecil; regex pertama membuang tanda kutip, kurung buka, atau spasi di AWAL dan tanda kutip, kurung tutup, titik, atau tanda seru di AKHIR
  // (/^[...]+|[...]+$/g, dua alternatif dengan flag g agar keduanya berlaku); regex kedua memadatkan spasi berderet menjadi satu. Contoh: "(N/A)." menjadi "n/a".
  const n = raw
    .toLowerCase()  // huruf kecil
    .replace(/^[\s"'`([{]+|[\s"'`)\]}.!]+$/g, '')  // buang tanda kutip, kurung, titik, dan tanda seru di awal dan akhir
    .replace(/\s+/g, ' ')  // rapatkan spasi ganda
  // Cocokkan dengan daftar nilai kosong (N/A, none, tidak ada, dan sebagainya)
  return NULL_LIKE_RE.test(n)
}

/** Jumlah kalimat. Titik sesudah singkatan pendek ("St. Louis", "Dr. Budi", "Jl. Kaliurang") dan alamat ("e.g.") bukan akhir kalimat. */
export function sentenceCount(text: string): number {
  // Ubah ke teks dan buang spasi di ujung
  const t = String(text ?? '').trim()
  // Teks kosong: 0 kalimat
  if (!t) return 0
  // Mulai dari 1 kalimat
  let count = 1
  // Regex batas kalimat dengan tiga bagian: ([^\s.!?]+) = kata sebelum tanda akhir (grup 1); [.!?]+ = tanda akhir kalimat; (\s+)(?=[\p{L}\p{N}"'(]) = spasi lalu "lookahead" (cek ke depan tanpa
  // menghabiskan karakter) bahwa kata berikutnya diawali huruf, angka, kutip, atau kurung buka. Flag g = cari semua, u = dukung Unicode (\p{L} = huruf dari bahasa apa pun).
  const boundary = /([^\s.!?]+)[.!?]+(\s+)(?=[\p{L}\p{N}"'(])/gu
  // Telusuri setiap batas kalimat (tanda akhir diikuti spasi dan huruf besar atau angka)
  for (const m of t.matchAll(boundary)) {
    // Kata sebelum tanda akhir kalimat
    const token = m[1]
    // Kata pendek (kurang dari 3 huruf, mis. "St", "Dr", "Jl") atau yang sudah mengandung titik ("e.g") dianggap singkatan, bukan akhir kalimat.
    if (token.length < 3 || token.includes('.')) continue
    // Hitung kalimat baru
    count++
  }
  // Baris baru juga dihitung sebagai pemisah kalimat: regex /\s*\n\s*(?=\S)/g = baris baru (dengan spasi di sekitarnya) yang diikuti karakter bukan spasi. `?? []` menangani hasil match null (tidak ada kecocokan).
  count += (t.match(/\s*\n\s*(?=\S)/g) ?? []).length
  // Kembalikan jumlah kalimat
  return count
}

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 2: tautan profil

// SOCIAL_RE: nama jejaring atau situs profil di label ("stack ?overflow" = "stackoverflow" atau "stack overflow"). \b = batas kata, agar "xfacebook" tidak ikut.
const SOCIAL_RE = /\b(?:facebook|instagram|tiktok|youtube|twitter|fka twitter|telegram|discord|medium|behance|dribbble|kaggle|stack ?overflow|gitlab|bitbucket)\b/
// TWITTER_RE: Twitter atau X. Karena "x" satu huruf terlalu ambigu, hanya diterima bila label hanya "x" (^x$) atau diikuti kata pendukung (profile, handle, account, url, link, username).
const TWITTER_RE = /\btwitter\b|^x$|^x (?:profile|handle|account|url|link|username)\b/
// QUESTION_START_RE: label diawali kata tanya Inggris atau Indonesia. Label berupa pertanyaan ("Do you have a LinkedIn profile?") bukan kolom tautan.
const QUESTION_START_RE = /^(?:do|did|does|have|has|are|is|will|would|can|could|should|which|what|when|where|how|why|apakah|pernah|pernahkah|dimana|di mana|kapan|mengapa)\b/
// GENERIC_LABEL_RE: label yang terlalu umum untuk menentukan jenis kolom (mis. "Profile", "Handle", "Other"); isi teks bantuan yang akan menentukan.
const GENERIC_LABEL_RE = /^(?:profile|profil|account|akun|username|user name|handle|other|lainnya|custom|additional|extra|input|field|text)$/

/**
 * Label kolom yang sudah dinormalisasi. Memakai label; bila kosong, placeholder, lalu name, lalu elementId (`||` = ambil yang pertama tidak kosong).
 */
function ownLabel(c: FitControl): string {
  // Label dasar kolom: label, placeholder, name, atau id, dinormalkan
  return normalize(c.label || c.placeholder || c.name || c.elementId || '')
}

/** Kolom teks satu baris yang meminta tautan atau alamat profil. Pertanyaan ("Do you have a LinkedIn profile?") bukan kolom tautan. */
export function isProfileLinkControl(c: FitControl): boolean {
  // Langkah isProfileLinkControl: (1) hanya kolom teks; (2) type=url pasti kolom tautan; (3) label berupa pertanyaan (ada "?", diawali kata tanya, atau lebih dari 8 kata) -> bukan kolom tautan;
  // (4) label menyebut jejaring sosial atau Twitter/X -> kolom tautan; (5) isUrlishControl dari extension-field-guards (kata kunci url/link di label, name, id) -> kolom tautan;
  // (6) label kosong atau terlalu umum -> lihat teks bantuan untuk kata url, link, tautan, atau profile; (7) selain itu bukan.
  if (c.kind !== 'text') return false
  if (String(c.inputType ?? '').toLowerCase() === 'url') return true  // kolom bertipe url pasti kolom tautan
  // Label yang sudah dinormalkan
  const own = ownLabel(c)
  // Label asli untuk mengecek tanda tanya
  const rawLabel = String(c.label || c.placeholder || '')
  // Label berbentuk pertanyaan atau lebih dari 8 kata bukan kolom tautan profil
  if (rawLabel.includes('?') || QUESTION_START_RE.test(own) || wordCount(own) > 8) return false
  // Label menyebut situs sosial atau X (Twitter): kolom tautan profil
  if (SOCIAL_RE.test(own) || TWITTER_RE.test(own) || /^x (?:fka )/.test(own)) return true
  // Cek lewat pendeteksi kolom URL umum
  if (
    // Kirim ciri kolom ke pendeteksi
    isUrlishControl({
      kind: 'text',  // jenis text
      label: c.label ?? '',  // label
      groupLabel: c.groupLabel ?? '',  // label kelompok
      name: c.name ?? '',  // nama
      placeholder: c.placeholder ?? '',  // placeholder
      inputType: c.inputType ?? '',  // tipe input
      elementId: c.elementId,  // id elemen
      inputMode: c.inputMode,  // mode input
    } as Parameters<typeof isUrlishControl>[0])  // tipe parameter diambil dari pendeteksi agar sesuai
  ) {
    return true  // kolom dikenali sebagai tautan
  }
  // Label polos atau kosong: kata kunci di teks bantuan ("Paste your profile link") menentukan.
  if (!own || GENERIC_LABEL_RE.test(own)) return /\b(?:urls?|links?|tautan|profile)\b/.test(normalize(c.helperText ?? ''))
  return false  // bukan kolom tautan profil
}

/**
 * Apakah kolom ini kolom Twitter/X (dari label atau atribut name). Hanya kolom ini yang menerima nama pengguna polos ("@budi") sebagai pengganti URL.
 */
const isTwitterControl = (c: FitControl): boolean => TWITTER_RE.test(ownLabel(c)) || /^x fka/.test(ownLabel(c)) || /\btwitter\b/.test(normalize(c.name ?? ''))

/** Satu alamat web: berskema http(s), atau tanpa skema tetapi berbentuk domain ("hans-porto-web.vercel.app", "www.x.com/budi"). */
export function looksLikeWebUrl(value: string): boolean {
  // Langkah looksLikeWebUrl: (1) kosong atau mengandung spasi -> bukan URL; (2) berskema http(s): harus bisa di-parse `new URL` dan hostname-nya berakhir titik + minimal 2 huruf (TLD);
  // (3) tanpa skema: dianggap URL bila lolos isUrlValue atau berbentuk domain (regex: label-label domain berakhir titik, TLD 2+ huruf, port opsional, path/query/fragment opsional).
  const v = value.trim()
  if (!v || /\s/.test(v)) return false  // kosong atau berisi spasi: bukan URL
  if (/^https?:\/\//i.test(v)) {  // nilai diawali http:// atau https://
    try {  // coba parse sebagai URL
      const u = new URL(v)  // objek URL hasil parse
      return (u.protocol === 'http:' || u.protocol === 'https:') && /\.[a-z]{2,}$/i.test(u.hostname)  // hanya protokol http(s) dan host berakhiran domain atas (misal .com)
    } catch {  // gagal diparse
      return false  // bukan URL
    }
  }
  // Regex domain tanpa skema: ^(?:[a-z0-9-]+\.)+ = satu atau lebih label domain berakhir titik; [a-z]{2,} = TLD; (?::\d+)? = port opsional; (?:[/?#]\S*)? = path, query, atau fragment opsional; flag i = abaikan huruf besar-kecil.
  return isUrlValue(v) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(v)
}

// Regex nama pengguna: ^@?[A-Za-z0-9_]{1,15}$ = tanda @ opsional diikuti 1 sampai 15 huruf, angka, atau garis bawah (batas panjang nama pengguna X).
/** Nama pengguna X atau Twitter tanpa tautan: "HGunawan07" atau "@HGunawan07" (1 sampai 15 huruf, angka, garis bawah). */
const isBareHandle = (value: string): boolean => /^@?[A-Za-z0-9_]{1,15}$/.test(value.trim())

// STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
// Situs profil yang dikenal: label kolom menyebut situsnya dan alamat yang diketik harus milik situs itu. SmartRecruiters menolak
// "Please enter a valid Facebook profile URL." untuk alamat LinkedIn di kolom Facebook.
const PROFILE_SITES: ReadonlyArray<{ label: RegExp; host: RegExp }> = [
  // Pasangan: pola label kolom (mis. kolom menyebut "Facebook") dan pola hostname yang sah untuk situs itu. (?:^|\.) = awal teks atau titik, supaya "m.facebook.com" cocok tetapi "notfacebook.com" tidak.
  { label: /\bfacebook\b/, host: /(?:^|\.)(?:facebook\.com|fb\.com|fb\.me)$/ },
  { label: /\binstagram\b/, host: /(?:^|\.)instagram\.com$/ },  // Instagram
  { label: /\btiktok\b/, host: /(?:^|\.)tiktok\.com$/ },  // TikTok
  { label: /\byoutube\b/, host: /(?:^|\.)(?:youtube\.com|youtu\.be)$/ },  // YouTube (termasuk youtu.be)
  { label: /\btwitter\b|^x$|^x (?:profile|handle|account|url|link|username)\b|^x fka\b/, host: /(?:^|\.)(?:x\.com|twitter\.com)$/ },  // X atau Twitter
  { label: /\blinkedin\b/, host: /(?:^|\.)(?:linkedin\.com|lnkd\.in)$/ },  // LinkedIn (termasuk lnkd.in)
  { label: /\bgithub\b/, host: /(?:^|\.)github\.com$/ },  // GitHub
  { label: /\bgitlab\b/, host: /(?:^|\.)gitlab\.com$/ },  // GitLab
  { label: /\bmedium\b/, host: /(?:^|\.)medium\.com$/ },  // Medium
  { label: /\bbehance\b/, host: /(?:^|\.)behance\.net$/ },  // Behance
  { label: /\bdribbble\b/, host: /(?:^|\.)dribbble\.com$/ },  // Dribbble
  { label: /\bkaggle\b/, host: /(?:^|\.)kaggle\.com$/ },  // Kaggle
]

/**
 * Mengambil hostname dari alamat (alamat tanpa skema diberi https:// dulu). Nilai kembali: hostname huruf kecil, atau null bila kosong, mengandung spasi, atau tidak bisa di-parse.
 */
function hostOf(value: string): string | null {
  // Spasi berarti bukan satu alamat. Alamat tanpa skema diberi "https://" supaya `new URL` bisa mem-parse-nya.
  const v = value.trim()
  if (!v || /\s/.test(v)) return null  // kosong atau berisi spasi: tidak ada host
  try {  // coba parse
    return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).hostname.toLowerCase()  // tambahkan https:// bila belum ada, lalu ambil hostname huruf kecil
  } catch {  // gagal diparse
    return null  // tidak ada host
  }
}

/** true bila label kolom menyebut satu atau lebih situs profil dan alamat `value` milik situs lain yang dikenal. Label tanpa situs ("Website") tidak pernah bentrok. */
export function isWrongProfileSite(c: FitControl, value: string): boolean {
  // Label kolom yang sudah dinormalkan
  const own = ownLabel(c)
  // Logika isWrongProfileSite: ambil situs-situs yang disebut label; label tanpa situs (mis. "Website") -> false. Cari situs pemilik hostname alamat. Salah tempat bila hostname itu milik situs
  // yang dikenal tetapi BUKAN salah satu situs yang disebut label (alamat LinkedIn di kolom Facebook). Hostname yang tidak dikenal tidak dianggap salah tempat.
  const named = PROFILE_SITES.filter((s) => s.label.test(own))
  if (named.length === 0) return false  // label tidak menyebut situs tertentu: tidak bisa salah situs
  // Host dari nilai yang diisi
  const host = hostOf(value)
  if (!host) return false  // nilai bukan alamat: bukan urusan fungsi ini
  // Situs yang sebenarnya dimiliki host itu
  const actual = PROFILE_SITES.find((s) => s.host.test(host))
  // Salah situs bila host dikenal tetapi bukan situs yang disebut label
  return actual !== undefined && !named.includes(actual)
}

/** Jejaring sosial pribadi (bukan LinkedIn, GitHub, atau situs portofolio): tidak ada token profil untuknya, jadi tanpa jawaban tersimpan kolomnya kosong. */
const PERSONAL_SOCIAL_RE = /\b(?:facebook|instagram|tiktok|youtube|snapchat|pinterest|threads|telegram|discord|whatsapp)\b/

/**
 * Apakah kolom ini meminta tautan jejaring sosial pribadi (Facebook, Instagram, TikTok, X, dst.) yang tidak punya token profil.
 * Dipakai extension-planner untuk mengosongkan kolom bila tidak ada jawaban tersimpan. LinkedIn, GitHub, dan portofolio sengaja tidak termasuk (PERSONAL_SOCIAL_RE).
 */
export function isSocialNetworkControl(c: FitControl): boolean {
  if (c.kind !== 'text' || !isProfileLinkControl(c)) return false  // hanya kolom teks tautan profil yang bisa jadi kolom sosial
  // Label dinormalkan
  const own = ownLabel(c)
  // Sosial pribadi bila label menyebut jejaring sosial atau X
  return PERSONAL_SOCIAL_RE.test(own) || TWITTER_RE.test(own) || /^x fka\b/.test(own)
}

/** Bentuk baku sebuah alamat untuk dibandingkan: tanpa skema, www, "@", garis miring akhir, huruf kecil. */
export function canonicalLink(value: string): string {
  // Nilai ke teks
  return String(value ?? '')
    .trim()  // buang spasi
    .toLowerCase()  // huruf kecil
    // Rantai membentuk kunci perbandingan: buang skema http(s)://, awalan www., tanda @ di depan, dan garis miring, tanda tanya, atau pagar di akhir (regex /[/?#]+$/).
    // Contoh: "https://www.Facebook.com/budi/" dan "facebook.com/budi" menjadi "facebook.com/budi".
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')  // buang www.
    .replace(/^@/, '')  // buang tanda @ di depan
    .replace(/[/?#]+$/, '')  // buang garis miring atau tanda tanya di belakang
}

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 3 dan 4: kota dan kolom pendek

// LOCATION_RE: kata yang menandai kolom kota atau lokasi (Inggris dan Indonesia).
const LOCATION_RE = /\b(?:city|kota|kabupaten|location|lokasi|domisili|town)\b/
// SHORT_IDENTITY_RE: kolom identitas yang isinya pendek: nama (depan, belakang, lengkap, panggilan), telepon, email, kode pos, kota. Terdiri dari beberapa alternatif dipisah "|"; "?" membuat
// bagian sebelumnya opsional (mis. "first ?name" = "firstname" atau "first name").
const SHORT_IDENTITY_RE =
  /(?:\b(?:first|last|full|given|family|sur|nick|middle|preferred) ?name\b|^(?:your |applicant )?name$|^nama(?: lengkap| depan| belakang| panggilan)?$|\b(?:phone|telephone|telepon|mobile|whatsapp|handphone|no hp|email|e mail)\b|\b(?:zip|postal|postcode|kode pos)\b|\b(?:city|kota)\b)/  // nama, telepon, email, kode pos, dan kota: kolom identitas yang jawabannya pendek

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 5: motivasi khusus lowongan

// MOTIVATION_RE dibangun dari daftar pola teks yang digabung dengan "|" (atau). String.raw membuat backslash apa adanya (tidak perlu ditulis dua kali). Pola mengenali pertanyaan motivasi atau minat
// pada satu lowongan, mis. "why do you want to join", "motivation", "cover letter", "let us know about your interest", "mengapa tertarik melamar". `.{0,60}` = sampai 60 karakter apa saja di antara kata kunci.
const MOTIVATION_RE = new RegExp(
  // Pola pertanyaan motivasi untuk satu lowongan, digabung dengan garis tegak sebagai pemisah pilihan
  [
    String.raw`\bwhy\b.{0,60}\b(?:interested|interest|apply|applying|join|joining|want|work|working|choose|chose|excited|us|this (?:role|position|job|company|team|opportunity))\b`,  // "why ... interested/apply/join this company" dan sejenisnya
    String.raw`\binterest(?:ed)? (?:in|at) (?:this|the|our|us|working|joining|applying|being|becoming)\b`,  // "interested in this/our ..."
    String.raw`\binterest(?:ed)? (?:in )?(?:working|joining|to work)\b`,  // "interested in working/joining"
    String.raw`\bmotivation\b`,  // kata motivation
    String.raw`\bmotivasi\b`,  // kata motivasi
    String.raw`\bmessage to (?:the )?hiring\b`,  // "message to hiring ..."
    String.raw`\bcover letter\b`,  // cover letter
    String.raw`\bsurat lamaran\b`,  // surat lamaran
    String.raw`\btell us why\b`,  // "tell us why"
    String.raw`\blet (?:the|us|our) (?:company|team|hiring)\b.{0,30}\bknow\b`,  // "let the company know"
    String.raw`\bmengapa\b.{0,40}\b(?:tertarik|melamar|ingin bergabung|memilih)\b`,  // "mengapa ... tertarik/melamar"
    String.raw`\balasan (?:melamar|tertarik|bergabung|memilih)\b`,  // "alasan melamar/tertarik"
    String.raw`\bwhat (?:excites|attracts|draws|interests) you\b`,  // "what excites you"
    // STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
    // Label asli dari jawaban tersimpan produksi: "Tell us what motivates you to apply for Decathlon Indonesia?" dan
    // "What's most exciting to you about Palantir's mission". Tanpa pola ini jawaban untuk perusahaan lain ikut terpakai.
    String.raw`\bwhat (?:motivates?|motivated|drew|attracted|inspires?|inspired) you\b`,
    String.raw`\bmost (?:exciting|interesting|appealing)\b.{0,30}\babout\b`,  // "most exciting about"
    String.raw`\bmemotivasi (?:anda|kamu)\b`,  // "memotivasi anda"
    String.raw`\bapa yang (?:membuat|mendorong) (?:anda|kamu) (?:tertarik|melamar|ingin)\b`,  // "apa yang membuat anda tertarik"
    String.raw`\bgood (?:fit|match) for (?:this|the|our)\b`,  // "good fit for this"
  ].join('|')  // gabungkan semua pola jadi satu regex
)

/** Teks yang menandai pertanyaan motivasi atau minat pada satu lowongan. Dipakai juga untuk label jawaban tersimpan. */
export function isJobSpecificMotivation(text: unknown): boolean {
  // Teks dinormalisasi dulu (huruf kecil, tanda baca jadi spasi) lalu dicocokkan. Dipakai untuk label kolom, label jawaban tersimpan, dan judul bagian formulir.
  return MOTIVATION_RE.test(normalize(text))
}

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 6: isi jawaban menyebut perusahaan atau peran lain (UAT-030)

// STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
// Jawaban tersimpan tidak punya id lowongan (tabel `user_form_answers` hanya menyimpan kunci, label, dan isi). Label pertanyaan
// tidak selalu menandai teks khusus lowongan ("Cover note", "Anything else you want to share?"), jadi isinya diperiksa: bila memuat
// nama perusahaan atau peran yang BUKAN lowongan ini ("Dear Grab hiring team", "Decathlon's mission", "apply for Decathlon
// Indonesia"), jawaban itu ditulis untuk lowongan lain dan tidak dipakai ulang. Hanya pola yang jelas menunjuk majikan atau peran
// yang dipakai (sapaan, milik-perusahaan, "join", "apply to", "work at"); nama teknologi atau proyek pengguna tidak ikut.
const NAME_WORD = String.raw`[A-Z][\p{L}\p{N}&.'’-]*`
// NAME_WORD (di atas): satu kata nama, diawali huruf besar lalu huruf/angka Unicode atau karakter &, titik, apostrof, tanda hubung. NAME_AFTER_CUE: nama majikan = 1 sampai 4 kata nama berurutan
// (opsional didahului "the"), dicocokkan tepat di awal potongan teks (^). Flag u = dukung Unicode.
const NAME_AFTER_CUE = new RegExp(String.raw`^(?:the\s+)?(${NAME_WORD}(?:\s+${NAME_WORD}){0,3})`, 'u')
/** Pola pembuka (huruf besar atau kecil) yang diikuti nama perusahaan atau peran. */
const EMPLOYER_CUES: readonly RegExp[] = [
  // Setiap pola menangkap bagian PEMBUKA saja (sapaan, "join", "apply to", "work at", "melamar di", dst.); nama majikan dibaca dari teks sesudahnya oleh employerMentions. Flag g = semua kemunculan, i = abaikan huruf besar-kecil.
  /\b(?:dear|hi|hello)\s+/gi,
  /\bjoin(?:ing)?\s+/gi,  // "join ..." diikuti nama perusahaan
  /\bapply(?:ing)?\s+(?:to|for|at|with)\s+/gi,  // "apply to/for/at ..."
  /\bapplications?\s+(?:to|for|at)\s+/gi,  // "application to/for ..."
  /\bwork(?:ing)?\s+(?:at|for)\s+/gi,  // "work at/for ..."
  /\b(?:career|careers|role|position|internship|opportunity|job|vacancy)\s+(?:at|with)\s+/gi,  // "career/role/position ... at/with ..."
  /\b(?:melamar|bergabung|bekerja|tertarik)\s+(?:di|pada|dengan|ke)\s+/gi,  // versi Indonesia: melamar di, bergabung dengan, dan sebagainya
]
// POSSESSIVE_NAME: nama + 's + kata milik-perusahaan, mis. "Decathlon's mission" (mission, vision, values, culture, team, products, platform, dst.). Grup 1 = nama. Flag g (semua) dan u (Unicode).
const POSSESSIVE_NAME = new RegExp(
  String.raw`(${NAME_WORD}(?:\s+${NAME_WORD}){0,2})['’]s\s+(?:mission|vision|values|culture|team|teams|products?|platform|commitment|journey|impact|story)\b`,  // nama kepemilikan ("Acme's mission"), diikuti kata seperti misi, budaya, tim
  'gu'  // flag global dan Unicode
)
/** Kata yang bukan nama perusahaan: sapaan umum, nama peran generik, dan kata hukum. */
const NOT_A_NAME = new Set([
  // Daftar kata hukum dan kata umum yang sering muncul di sapaan tetapi bukan nama perusahaan ("Dear Hiring Team"), atau akhiran badan usaha (pt, tbk, inc, ltd). Set dipakai agar pencarian kata cepat (has).
  'hiring', 'recruiting', 'recruitment', 'recruiter', 'talent', 'hr', 'human', 'resources', 'manager', 'team', 'committee', 'company',
  'organization', 'organisation', 'sir', 'madam', 'there', 'all', 'everyone', 'i', 'we', 'my', 'this', 'your', 'our', 'the', 'a', 'an',  // kata umum yang bukan nama perusahaan
  'pt', 'cv', 'tbk', 'inc', 'llc', 'ltd', 'corp', 'co', 'group', 'indonesia', 'id', 'and', 'of', 'in', 'at', 'for', 'to',  // singkatan badan usaha dan kata penghubung
])

/**
 * Memecah nama menjadi kata-kata kunci: normalisasi, pecah di spasi, buang kata satu huruf dan kata di NOT_A_NAME. Dipakai untuk membandingkan "Decathlon Indonesia" dengan "decathlon".
 */
const nameTokens = (text: unknown): string[] =>
  // Normalkan teks
  normalize(text)
    .split(' ')  // pecah per kata
    .filter((t) => t.length > 1 && !NOT_A_NAME.has(t))  // buang kata satu huruf dan kata yang bukan nama

/** Nama perusahaan atau peran yang disebut `text` lewat pola yang jelas (huruf besar kecil dibedakan hanya untuk namanya). */
export function employerMentions(text: unknown): string[] {
  // Langkah employerMentions: (1) untuk tiap pola pembuka, cari semua kemunculannya di teks dan baca nama sesudahnya; (2) cari pola milik-perusahaan ("X's mission"); (3) buang nama yang seluruh katanya
  // termasuk kata umum (nameTokens kosong). Nilai kembali: daftar nama majikan yang disebut, mungkin kosong.
  const raw = String(text ?? '')
  // Daftar nama yang ditemukan
  const found: string[] = []
  // Telusuri setiap pola penanda perusahaan
  for (const cue of EMPLOYER_CUES) {
    // Regex berflag g menyimpan posisi (lastIndex) antar-pemakaian; direset ke 0 supaya hasil tidak bergantung pemanggilan sebelumnya (fungsi murni).
    cue.lastIndex = 0
    // Telusuri setiap kemunculan penanda
    for (const m of raw.matchAll(cue)) {
      // Ambil sampai 120 karakter sesudah pembuka, lalu baca nama majikan di awalnya. `m.index ?? 0` = posisi kecocokan (undefined dianggap 0).
      const rest = raw.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 120)
      // exec memberi array hasil atau null; `?.[1]` = ambil grup 1 bila ada. Tanda baca di ujung nama dibuang (regex /[.'’&-]+$/).
      const name = NAME_AFTER_CUE.exec(rest)?.[1]
      if (name) found.push(name.replace(/[.'’&-]+$/, ''))  // simpan nama tanpa tanda baca di ujung
    }
  }
  // Atur ulang posisi pencarian regex global
  POSSESSIVE_NAME.lastIndex = 0
  // Cari nama dari pola kepemilikan, lalu simpan
  for (const m of raw.matchAll(POSSESSIVE_NAME)) found.push(m[1].replace(/[.'’&-]+$/, ''))
  // Buang hasil yang tidak punya kata bermakna
  return found.filter((n) => nameTokens(n).length > 0)
}

/** Nama perusahaan atau peran lain (bukan lowongan ini dan bukan organisasi milik pengguna) yang disebut `texts`, atau null. */
function otherJobMention(texts: readonly string[], ctx: FitContext): string | null {
  // Nama perusahaan lowongan ini
  const company = String(ctx.job?.company ?? '').trim()
  if (!company) return null  // tidak ada konteks lowongan: aturan ini tidak berjalan
  // Kumpulan kata milik lowongan ini: nama perusahaan, judul posisi, dan organisasi milik pengguna sendiri (tempat kerja, kampus). Spread `...` menggabung tiga array menjadi satu Set.
  const mine = new Set([...nameTokens(company), ...nameTokens(ctx.job?.title ?? ''), ...(ctx.ownOrgs ?? []).flatMap((o) => nameTokens(o))])
  // Untuk tiap teks (label tersimpan dan isi jawaban), tiap nama majikan yang disebut diperiksa: bila TIDAK ada satu pun katanya yang termasuk kumpulan milik lowongan ini, nama itu dianggap perusahaan atau peran lain
  // dan dikembalikan sebagai bukti penolakan. `some` = true bila minimal satu elemen memenuhi syarat.
  for (const text of texts) {
    // Telusuri nama yang disebut dalam teks
    for (const mention of employerMentions(text)) {
      // Kata bermakna dari nama itu
      const tokens = nameTokens(mention)
      // Nama asing bila tidak ada kata yang sama dengan perusahaan, judul, atau organisasi milik pengguna sendiri
      if (tokens.length > 0 && !tokens.some((t) => mine.has(t))) return mention
    }
  }
  // Tidak ada penyebutan perusahaan lain
  return null
}

// ---------------------------------------------------------------------------------------------------------------------

/**
 * Apakah jawaban tersimpan `answer` boleh mengisi `control`.
 *   1. Nilai kosong ("N/A", "-", "none", "tidak ada"): tidak pernah diketik ke kolom teks. Kolom opsional dibiarkan kosong
 *      (`leaveEmpty`), kolom wajib jatuh ke langkah berikutnya. Dropdown dan radio yang pilihannya persis "N/A" tetap boleh.
 *   2. Kolom tautan profil: hanya URL web, atau nama pengguna untuk X dan Twitter.
 *   3. Kolom kota atau lokasi: bukan kalimat, paling banyak 6 kata dan 60 huruf.
 *   4. Kolom pendek (nama, telepon, email, kode pos, kota, atau `maxLength` <= 100): satu kalimat, paling banyak 100 huruf.
 *   5. Teks motivasi atau minat pada lowongan ini: tidak pernah dari jawaban tersimpan; model menulisnya untuk lowongan ini.
 *   6. Teks bebas yang (label tersimpan atau isinya) menyebut perusahaan atau peran lain, bila konteks lowongan diberikan (UAT-030).
 *   7. Kolom tautan satu situs yang diisi alamat situs lain (UAT-029): LinkedIn di kolom Facebook.
 * Nilai yang lolos dipakai persis seperti sebelumnya.
 */
export function savedAnswerFits(control: FitControl, answer: string, ctx: FitContext = {}): SavedAnswerFit {
  // Nilai jawaban sebagai teks tanpa spasi di ujung
  const value = String(answer ?? '').trim()
  // Jenis kolom
  const kind = control.kind
  // Kolom punya pilihan tetap atau tidak
  const hasOptions = (control.options?.length ?? 0) > 0
  // Jenis kolom: freeText = kolom teks, textarea, atau select tanpa pilihan (diketik bebas). Kolom dengan daftar pilihan dicocokkan lewat option-match di tempat lain, jadi aturan teks tidak berlaku.
  const freeText = kind === 'text' || kind === 'textarea' || (kind === 'select' && !hasOptions)
  // Wajib diisi atau tidak
  const required = control.required === true

  // Aturan 1: nilai kosong atau "N/A" tidak pernah diketik. Detail dipotong 20 karakter agar log tetap pendek. leaveEmpty = !required: kolom opsional dibiarkan kosong, kolom wajib lanjut ke langkah lain.
  if (freeText && isNullLikeAnswer(value)) return reject('null_like', `"${value.slice(0, 20)}" bukan jawaban`, !required)

  // Aturan 5 dan 6 hanya untuk teks bebas. Aturan 5: label atau placeholder (atau judul bagian untuk textarea) menandai pertanyaan motivasi -> ditolak karena jawaban tersimpan tidak punya id lowongan.
  if (kind === 'text' || kind === 'textarea') {
    // Gabungan label dan placeholder untuk cek pertanyaan motivasi
    const motivationText = [control.label, control.placeholder].join(' ')
    // Kolom textarea di bagian bertajuk motivasi juga dianggap pertanyaan motivasi
    const inMotivationSection = kind === 'textarea' && isJobSpecificMotivation([control.sectionHeading, control.groupHeading].filter(Boolean).join(' '))
    if (isJobSpecificMotivation(motivationText) || inMotivationSection) {  // pertanyaan motivasi
      // Tolak: teks motivasi untuk satu lowongan tidak boleh diambil dari jawaban tersimpan
      return reject('job_specific', 'teks motivasi untuk satu lowongan: jawaban tersimpan tidak punya id lowongan')
    }
    // STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
    // Teks bebas yang ditulis untuk perusahaan atau peran lain ("Dear Grab hiring team", "Decathlon's mission"): bukan untuk lowongan ini.
    if (!isProfileLinkControl(control)) {
      // Aturan 6: label tersimpan dan isi jawaban diperiksa; bila menyebut perusahaan atau peran selain lowongan ini, jawaban ditolak. Kolom tautan profil dikecualikan karena isinya URL, bukan teks bebas.
      const other = otherJobMention([ctx.savedLabel ?? '', value], ctx)
      // Tolak bila jawaban tersimpan menyebut perusahaan atau peran lain
      if (other) return reject('job_specific', `jawaban tersimpan menyebut perusahaan atau peran lain: ${other.slice(0, 40)}`)
    }
  }

  // Aturan 2: kolom tautan profil hanya menerima URL web (atau nama pengguna polos untuk X/Twitter). Selain itu ditolak (not_a_url); kolom opsional dikosongkan.
  if (kind === 'text' && isProfileLinkControl(control)) {
    // Nilai harus URL web, atau nama pengguna untuk X
    const ok = looksLikeWebUrl(value) || (isTwitterControl(control) && isBareHandle(value))
    // Bukan URL: tolak, dan kosongkan bila kolom opsional
    if (!ok) return reject('not_a_url', 'kolom tautan profil, nilainya bukan URL', !required)
    // STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
    if (isWrongProfileSite(control, value)) return reject('wrong_site', 'kolom tautan satu situs, nilainya alamat situs lain', !required)
  }

  // Aturan 3: kolom kota atau lokasi (label pendek, bukan pertanyaan, bukan textarea) harus berupa tempat: paling banyak 6 kata, 60 huruf, satu kalimat, tanpa baris baru. Kalau tidak -> not_a_place.
  const own = ownLabel(control)
  if (freeText && kind !== 'textarea' && LOCATION_RE.test(own) && wordCount(own) <= 6 && !QUESTION_START_RE.test(own)) {  // kolom kota atau lokasi yang berupa teks singkat
    // Jumlah kata jawaban
    const words = wordCount(value)
    if (words > 6 || value.length > 60 || sentenceCount(value) > 1 || /\n/.test(value)) {  // terlalu panjang untuk nama tempat
      // Tolak: nilai terlalu panjang untuk nama tempat
      return reject('not_a_place', `kolom kota atau lokasi, nilainya ${words} kata dan ${value.length} huruf`)
    }
  }

  // Aturan 4: kolom pendek = kolom identitas (nama, telepon, email, kode pos, kota, atau inputType tel/email) dengan label pendek yang bukan pertanyaan.
  const shortIdentity =
    (kind === 'text' || (kind === 'select' && !hasOptions)) &&  // kolom teks atau select tanpa pilihan
    (SHORT_IDENTITY_RE.test(own) || control.inputType === 'tel' || control.inputType === 'email') &&  // label cocok pola identitas pendek, atau tipe telepon atau email
    wordCount(own) <= 6 &&  // label tidak lebih dari 6 kata
    !QUESTION_START_RE.test(own)  // label bukan pertanyaan
  // Kolom pendek juga bila maxLength-nya 100 atau kurang. Isi yang lebih dari 100 huruf atau lebih dari satu kalimat tidak muat -> too_long_for_short_field.
  // Kolom dibatasi maxLength 100 karakter atau kurang
  const shortField = (kind === 'text' || kind === 'textarea') && control.maxLength !== undefined && control.maxLength <= 100
  if ((shortIdentity || shortField) && (value.length > 100 || sentenceCount(value) > 1)) {  // kolom pendek menerima nilai lebih dari 100 huruf atau lebih dari satu kalimat
    // Tolak: nilai terlalu panjang untuk kolom pendek
    return reject('too_long_for_short_field', `kolom pendek, nilainya ${value.length} huruf dan ${sentenceCount(value)} kalimat`)
  }

  // Lolos semua aturan: jawaban dipakai persis seperti sebelumnya.
  return { ok: true }
}

// STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
/**
 * Jawaban buatan model untuk kolom tautan profil. Model tidak punya alamat Facebook, Instagram, atau situs pengguna: yang ia
 * ketik di sini hanya salah satu dari "N/A" (ditolak portal), alamat karangan (klaim tanpa dasar), atau alamat profil lain yang
 * salah tempat. Satu-satunya yang sah: alamat yang persis ada di profil atau jawaban tersimpan pengguna (`knownLinks`), di
 * kolom situs yang sama. Kolom opsional yang ditolak dibiarkan kosong (`leaveEmpty`); kolom wajib menjadi pertanyaan.
 */
export function profileLinkAnswerFits(control: FitControl, answer: string, knownLinks: Iterable<string>): SavedAnswerFit {
  // Langkah profileLinkAnswerFits: (1) bukan kolom tautan profil -> layak (bukan urusan fungsi ini); (2) nilai kosong atau "N/A" -> ditolak; (3) bukan URL (atau nama pengguna X) -> ditolak;
  // (4) alamat situs lain di kolom ini -> ditolak; (5) bandingkan bentuk baku alamat dengan setiap alamat yang diketahui (profil dan jawaban tersimpan); tidak ada yang sama -> ditolak (unverified_link).
  // Model tidak punya alamat sosial pengguna, jadi alamat yang tidak ada di sumber tepercaya dianggap karangan.
  const value = String(answer ?? '').trim()
  // Wajib diisi atau tidak
  const required = control.required === true
  // Selain kolom tautan profil, tidak ada aturan: lolos
  if (control.kind !== 'text' || !isProfileLinkControl(control)) return { ok: true }
  // Nilai kosong: tolak
  if (isNullLikeAnswer(value)) return reject('null_like', `"${value.slice(0, 20)}" bukan jawaban`, !required)
  // Nilai harus URL web, atau nama pengguna untuk X
  const urlOk = looksLikeWebUrl(value) || (isTwitterControl(control) && isBareHandle(value))
  // Bukan URL: tolak
  if (!urlOk) return reject('not_a_url', 'kolom tautan profil, nilainya bukan URL', !required)
  // Alamat situs lain dari yang disebut label: tolak
  if (isWrongProfileSite(control, value)) return reject('wrong_site', 'kolom tautan satu situs, nilainya alamat situs lain', !required)
  // Bentuk kanonik tautan untuk perbandingan
  const wanted = canonicalLink(value)
  // `knownLinks` bertipe Iterable (bisa array atau Set); for...of menelusurinya. Perbandingan memakai canonicalLink supaya skema, www, dan garis miring akhir tidak mempengaruhi.
  for (const known of knownLinks) if (canonicalLink(known) === wanted) return { ok: true }
  // Alamat tidak ada di profil maupun jawaban tersimpan: tolak, kemungkinan karangan model
  return reject('unverified_link', 'alamat tidak ada di profil atau jawaban tersimpan', !required)
}
