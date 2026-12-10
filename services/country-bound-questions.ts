/**
 * services/country-bound-questions.ts: aturan "perlu atau tidak" menampilkan kartu pertanyaan pribadi yang terikat negara (sponsor visa) pada layar persetujuan.
 *
 * PERAN FILE
 * Saat pengguna meninjau lamaran di /approvals, kartu seperti "Butuh sponsor visa?" tidak perlu muncul untuk lowongan di negara yang sama dengan negara pelamar.
 * File ini memutuskan relevan atau tidaknya, lalu menyusun alasan satu-dua kalimat ("Ditanya karena lowongan ini di Singapore, sedangkan negaramu Indonesia."). Semua fungsi MURNI
 * (tanpa jaringan dan tanpa database): masukannya data lowongan (lokasi, deskripsi) dan negara pelamar.
 * Kartu relevan bila (1) negara lowongan berbeda dari negara pelamar atau negara pelamar kosong, atau (2) deskripsi menyebut visa, izin kerja, sponsorship, hak bekerja, atau syarat kewarganegaraan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh services/approval-card-reasons.ts (`explainCountryBound`, `COUNTRY_BOUND_QUESTIONS`), yang dipakai api/routes/approval.ts saat persetujuan dibaca.
 * - Dipanggil juga oleh services/approval-answers.service.ts (`VISA_SPONSORSHIP_QUESTION` dan aturan pembuatan kartu) lewat api/routes/approval.ts saat persetujuan dibuat.
 * - Memanggil services/applicant-fallbacks.ts (`countryFromLocation`: mengenali nama negara dari teks).
 * - Hanya memengaruhi kartu pratinjau; pertanyaan visa pada formulir portal sebenarnya tetap ditanyakan agen kepada pengguna (worker dan ekstensi tidak memakai file ini).
 *
 * ANALOGI LARAVEL
 * Mirip class Policy/Rule kecil yang berisi aturan bisnis murni dan mudah dites (tanpa Eloquent/HTTP), dipanggil Controller untuk memutuskan tampilan.
 *
 * DAFTAR ISI
 * - VISA_SPONSORSHIP_QUESTION, COUNTRY_BOUND_QUESTIONS: teks kartu terikat negara.
 * - JobFacts, CountryBoundVerdict, MentionKind, MENTION_LABEL, ImmigrationMention: tipe dan label.
 * - MENTION_PATTERNS: daftar regex frasa visa/izin/kewarganegaraan di deskripsi.
 * - findImmigrationMention(description, applicantCountry): frasa paling awal yang ditemukan.
 * - US_STATE_CODES, LOCATION_FILLER, countriesInSegment, countriesFromJobLocation: membaca negara dari kolom lokasi.
 * - LOCATION_TRIGGER, countryFromDescription: membaca negara dari frasa di deskripsi.
 * - normalizeApplicantCountry, listCountries, explainCountryBound: hasil akhir.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak cukup mencari kata "visa" di deskripsi? Kata tunggal menghasilkan salah-positif ("Visa" nama perusahaan, "sponsorship" untuk acara, "citizenship" di pernyataan kesetaraan); karena itu dipakai frasa.
 * 2. Bagaimana negara lowongan ditentukan? Dari kolom `location` (bisa banyak tempat, penanda "Remote" diabaikan); bila tidak memuat negara, dari frasa di deskripsi ("based in ...").
 * 3. Bagaimana bila negara pelamar kosong? Kartu dianggap relevan dan alasan menyebut negaramu belum terisi di Profil/Pengaturan.
 */
// `countryFromLocation(teks)` mengembalikan nama negara kanonik (mis. "United States") atau null; dipakai di banyak fungsi di bawah.
import { countryFromLocation } from './applicant-fallbacks.js'

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts, tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * Pertanyaan pribadi yang terikat negara (UAT-049 / REQ-057): sponsor visa dan izin kerja. Kartunya hanya tampil di layar
 * persetujuan bila relevan, dan kartu yang tampil membawa alasannya. Fungsi murni: tanpa jaringan dan database.
 *
 * Kartu relevan bila salah satu benar:
 *   1. negara lowongan (kolom `location` baris `jobs`, atau frasa lokasi di deskripsi bila kolom itu tidak memuat negara)
 *      berbeda dari negara pelamar, atau negara pelamar belum terisi;
 *   2. deskripsi lowongan menyebut visa, izin kerja, sponsorship, hak bekerja, atau syarat kewarganegaraan.
 * Tanpa keduanya kartu dihilangkan, mis. pelamar Indonesia pada lowongan Indonesia (atau remote tanpa negara) tanpa
 * penyebutan di deskripsi.
 *
 * Hanya mengatur kartu pratinjau di layar persetujuan. Pertanyaan visa pada formulir portal yang sebenarnya tetap
 * ditanyakan agen ke pengguna seperti biasa (worker dan ekstensi tidak memakai berkas ini).
 */

// Teks kartu (pertanyaan) sponsor visa persis seperti yang dibuat approval-answers.service.ts; pencocokan kartu dilakukan lewat teks ini, sehingga jangan diubah tanpa mengubah pembuat kartunya.
/** Teks kartu sponsor visa di layar persetujuan. Dipakai approval-answers.service.ts dan penyaring kartu lama. */
export const VISA_SPONSORSHIP_QUESTION = 'Butuh sponsor visa?'

// Himpunan teks kartu terikat negara. `ReadonlySet<string>` = tipe himpunan read-only; `.has(teks)` dipakai penyaring kartu.
/** Teks kartu (`question`) yang terikat negara. Izin kerja belum punya kartu; tambahkan di sini bila kartunya dibuat. */
export const COUNTRY_BOUND_QUESTIONS: ReadonlySet<string> = new Set([VISA_SPONSORSHIP_QUESTION])

// JobFacts: bagian baris `jobs` yang dipakai (`location`, `description`), bertipe `unknown` karena isi database tidak dijamin string.
/** Kolom baris `jobs` yang dipakai. `workplace_type` ("remote" dan lain-lain) sengaja tidak dipakai: ia tidak memuat negara. */
export interface JobFacts {
  location?: unknown
  description?: unknown
}

// CountryBoundVerdict: keputusan: `relevant` (tampilkan kartu atau tidak) dan `reason` (hanya bila relevan).
export interface CountryBoundVerdict {
  relevant: boolean
  /** Alasan satu sampai dua kalimat untuk pengguna; hanya ada bila `relevant`. */
  reason?: string
}

// Jenis penyebutan di deskripsi: 'visa', 'permit' (izin kerja/tinggal), atau 'citizen' (syarat kewarganegaraan). Union tipe literal.
type MentionKind = 'visa' | 'permit' | 'citizen'

// Label bahasa Indonesia untuk tiap jenis penyebutan, dipakai menyusun kalimat alasan. `Record<MentionKind, string>` memaksa semua jenis punya label.
const MENTION_LABEL: Record<MentionKind, string> = {
  visa: 'sponsor visa',
  permit: 'izin kerja',
  citizen: 'syarat kewarganegaraan',
}

/**
 * MENTION_PATTERNS: daftar pola frasa di deskripsi lowongan yang menandakan pelamar butuh izin/visa. Tiap entri: `kind` (jenis), `re` (regex), dan `workIn` (opsional; true untuk pola "authorized to work in <tempat>").
 * Semua regex berflag `g` (cari semua kemunculan, dibutuhkan `matchAll`) dan `i` (tidak peduli huruf besar/kecil); `\b` = batas kata; `(?:...)` = grup tanpa penangkapan; `\s` = spasi; `?` = opsional.
 * Kalau diubah: pola yang terlalu longgar memunculkan kartu visa pada lowongan yang tidak menanyakannya; terlalu ketat membuat kartu yang seharusnya muncul hilang. Tes data nyata ada di tests/country-bound-questions.test.ts.
 */
/**
 * Frasa di deskripsi lowongan yang berarti pelamar harus punya izin tinggal atau kerja, atau butuh sponsor visa. Sengaja
 * tidak memakai kata tunggal: "Visa" (nama perusahaan), "sponsorship" (acara, beasiswa), dan "citizenship" (daftar
 * "tidak membeda-bedakan ... citizenship" di pernyataan kesetaraan kesempatan) muncul di lowongan yang tidak menanyakan visa.
 * Bentuk datanya diambil dari baris `jobs` production (4 Desember 2026): Anthropic, Agoda, Samsara, Datadog Jakarta,
 * Vidio, Nuansa Edukasi; lihat tests/country-bound-questions.test.ts.
 */
const MENTION_PATTERNS: Array<{ kind: MentionKind; re: RegExp; workIn?: true }> = [
  // "visa sponsor", "visa-sponsorship", "visa sponsored/sponsoring/sponsors" (pemisah spasi atau tanda hubung `[- ]`).
  { kind: 'visa', re: /\bvisa[- ]sponsor(?:ship|ed|ing|s)?\b/gi },
  // "sponsor ... visa": kata sponsor (dengan akhiran s/ed/ing), lalu 0 sampai 2 kata lain (`(?:\w+\s+){0,2}?`, malas), lalu "visa" atau "visas". Contoh "sponsor a work visa".
  { kind: 'visa', re: /\bsponsor(?:s|ed|ing)?\s+(?:\w+\s+){0,2}?visas?\b/gi },
  // "work visa", "working visa", "employment visa", "residence visa".
  { kind: 'visa', re: /\b(?:work|working|employment|residence)\s+visas?\b/gi },
  // "visa support/assistance/status/requirements/application/eligibility/transfer".
  { kind: 'visa', re: /\bvisas?\s+(?:support|assistance|status|requirements?|application|eligibility|transfer)\b/gi },
  // "relocation and visa", "visa or relocation", "visa & relocation" (dua arah, pemisah and/or/&).
  { kind: 'visa', re: /\b(?:relocation|visas?)\s+(?:and|or|&)\s+(?:relocation|visas?)\b/gi },
  // "immigration sponsorship", "employment sponsorship", "work sponsorship".
  { kind: 'visa', re: /\b(?:immigration|employment|work)\s+sponsorship\b/gi },
  // "sponsorship" diikuti dalam 30 karakter (tanpa melewati titik atau baris baru, `[^.\n]`) kata visa/work permit/immigration/employment.
  { kind: 'visa', re: /\bsponsorship\b[^.\n]{0,30}\b(?:visa|work permit|immigration|employment)\b/gi },
  // "visa kerja" (bahasa Indonesia).
  { kind: 'visa', re: /\bvisa\s+kerja\b/gi },
  // "work permit", "working permit", "work-permit" (bentuk jamak diterima).
  { kind: 'permit', re: /\bwork(?:ing)?[- ]permits?\b/gi },
  // "residence permit", "residency permit", "resident permit".
  { kind: 'permit', re: /\b(?:residence|residency|resident)\s+permits?\b/gi },
  // "right to work" atau "legal right to work".
  { kind: 'permit', re: /\b(?:legal\s+)?right\s+to\s+work\b/gi },
  // "work authorization" atau "employment authorisation" (ejaan s/z).
  { kind: 'permit', re: /\b(?:work|employment)\s+authori[sz]ation\b/gi },
  // Pola berikut menangkap TEMPAT sesudah "authorized to work in". Lookahead `(?=...)` mengintip tanpa memakan teks dan membawa grup tangkapan `([^.,;\n]{1,40})` (1 sampai 40 karakter bukan titik/koma/titik koma/baris baru).
  // Nilai tangkapan itu (`m[1]`) dipakai `findImmigrationMention` untuk melewati frasa bila tempatnya ada di negara pelamar sendiri. Flag `workIn: true` menandai pola ini.
  // "authorized to work in <tempat>": tempatnya ditangkap (di luar kutipan) supaya "Eligible to work in Jakarta Selatan"
  // (syarat domisili di lowongan Decathlon Indonesia) tidak dihitung sebagai syarat izin kerja bagi pelamar Indonesia.
  {
    kind: 'permit',
    re: /\b(?:legally\s+)?(?:authori[sz]ed|permitted|eligible|entitled)\s+to\s+work\b(?=(?:\s+(?:in|within)\s+(?:the\s+)?([^.,;\n]{1,40}))?)/gi,
    workIn: true,
  },
  // "izin kerja" atau "izin tinggal".
  { kind: 'permit', re: /\bizin\s+(?:kerja|tinggal)\b/gi },
  // KITAS atau KITAP (izin tinggal terbatas/tetap di Indonesia).
  { kind: 'permit', re: /\b(?:kitas|kitap)\b/gi },
  // "tenaga kerja asing" atau "warga negara asing".
  { kind: 'permit', re: /\b(?:tenaga\s+kerja|warga\s+negara)\s+asing\b/gi },
  // "citizen or permanent resident" / "citizens and residents" / "citizen/resident" (pemisah or/and//).
  { kind: 'citizen', re: /\bcitizens?\s+(?:or|and|\/)\s+(?:permanent\s+)?residents?\b/gi },
  // "permanent resident(s)" atau "permanent residency".
  { kind: 'citizen', re: /\bpermanent\s+residen(?:t|ts|cy)\b/gi },
  // "must be/hold (a|an) ... citizen" dengan 0 sampai 2 kata di antaranya (mis. "must be a US citizen").
  { kind: 'citizen', re: /\bmust\s+(?:be|hold)\s+(?:an?\s+)?(?:\w+\s+){0,2}?citizens?\b/gi },
  // "U.S. citizen", "US citizen", "US citizenship" (titik di-escape `\.`).
  { kind: 'citizen', re: /\b(?:u\.s\.|us)\s+citizen(?:s|ship)?\b/gi },
  // "citizenship required", "citizenship is required", "citizenship requirements".
  { kind: 'citizen', re: /\bcitizenship\s+(?:is\s+)?(?:required|requirements?)\b/gi },
]

// ImmigrationMention: hasil penemuan: `kind` dan `quote` (kutipan persis dari deskripsi, spasi dirapikan, maksimal 60 karakter).
export interface ImmigrationMention {
  kind: MentionKind
  /** Frasa persis dari deskripsi, spasi dirapikan dan dipotong 60 karakter. */
  quote: string
}

/**
 * findImmigrationMention: mencari penyebutan visa/izin kerja/syarat kewarganegaraan PALING AWAL di deskripsi.
 *
 * Parameter: `description` (teks apa pun), `applicantCountry` (opsional; bila ada, frasa "authorized to work in <tempat>" yang tempatnya di negara pelamar dilewati). Nilai kembali: `{ kind, quote }` atau `null`.
 * Langkah: (1) deskripsi harus string tidak kosong; (2) normalkan negara pelamar; (3) untuk tiap pola, `matchAll` menghasilkan kecocokan berurutan; pola `workIn` dilewati bila tempatnya di negara pelamar;
 * ambil kecocokan pertama yang sah per pola (`break`) dan simpan yang `index`-nya paling kecil; (4) rapikan spasi pada kutipan dan potong 60 karakter.
 * Efek samping: tidak ada. Kalau diubah: bila `break` dihapus, tiap pola tetap menghasilkan indeks paling awal sehingga hasil sama tetapi lebih lambat; bila pengecualian `workIn` dihapus, pelamar Indonesia dikira butuh izin pada "Eligible to work in Jakarta".
 */
/**
 * Penyebutan visa, izin kerja, atau syarat kewarganegaraan paling awal di deskripsi; null bila tidak ada. Bila
 * `applicantCountry` diberikan, "authorized to work in <tempat>" yang tempatnya ada di negara pelamar dilewati: pelamar
 * itu tidak butuh izin di negaranya sendiri.
 */
export function findImmigrationMention(description: unknown, applicantCountry?: unknown): ImmigrationMention | null {
  if (typeof description !== 'string' || !description.trim()) return null
  const applicant = normalizeApplicantCountry(applicantCountry)
  let best: { index: number; kind: MentionKind; text: string } | null = null
  for (const { kind, re, workIn } of MENTION_PATTERNS) {
    for (const m of description.matchAll(re)) {
      if (workIn && applicant && m[1] && countryFromLocation(m[1].trim()) === applicant) continue
      if (best === null || m.index < best.index) best = { index: m.index, kind, text: m[0] }
      break
    }
  }
  if (!best) return null
  return { kind: best.kind, quote: best.text.replace(/\s+/g, ' ').trim().slice(0, 60) }
}

// Kode dua huruf negara bagian Amerika Serikat. Dipakai hanya untuk bentuk "Kota, ST" ("San Francisco, CA") agar lokasi tanpa nama negara tetap dikenali sebagai United States. `'...'.split(' ')` memecah string menjadi array.
/** Kode negara bagian AS, hanya untuk bentuk "Kota, ST" di kolom lokasi ("San Francisco, CA"). */
const US_STATE_CODES = new Set(
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(
    ' '
  )
)

// LOCATION_FILLER: bagian lokasi yang hanya penanda cara kerja (remote, hybrid, on-site, anywhere, worldwide, global, flexible, travel required, work from home, wfh), bukan tempat. Regex dengan awalan dan akhiran `^...$` = seluruh bagian harus persis salah satunya.
/** Bagian lokasi yang hanya penanda cara kerja, bukan tempat. */
const LOCATION_FILLER = /^(?:remote(?:[- ]friendly|[- ]first)?|hybrid|on[- ]?site|anywhere|worldwide|global|flexible|travel[- ]required|work from home|wfh)$/i

// countriesInSegment: membaca daftar negara dari SATU bagian kolom lokasi.
//
// Langkah: (1) bila seluruh bagian dikenali sebagai negara, kembalikan itu; (2) pecah di tanda hubung (diapit spasi; hubung biasa, en dash, em dash) atau `,` `/` `(` `)`: regex `/\s+[-–—]\s+|[,/()]/`; abaikan potongan kosong dan potongan penanda cara kerja;
// kumpulkan negara unik; (3) bila belum ada, cek pola "..., ST" di akhir (`/,\s*([A-Z]{2})\s*$/`: koma, spasi, dua huruf besar, akhir teks) dan, bila ST kode negara bagian AS, hasilnya ['United States'].
/** Nama negara yang terbaca dari satu bagian kolom lokasi, mis. "Remote - US" -> United States. */
function countriesInSegment(segment: string): string[] {
  const whole = countryFromLocation(segment)
  if (whole) return [whole]
  const out: string[] = []
  for (const raw of segment.split(/\s+[-–—]\s+|[,/()]/)) {
    const piece = raw.trim()
    if (!piece || LOCATION_FILLER.test(piece)) continue
    const c = countryFromLocation(piece)
    if (c && !out.includes(c)) out.push(c)
  }
  if (out.length === 0) {
    const state = /,\s*([A-Z]{2})\s*$/.exec(segment.trim())
    if (state && US_STATE_CODES.has(state[1])) out.push('United States')
  }
  return out
}

// countriesFromJobLocation: negara-negara dari kolom `location` lowongan. Lokasi bisa berisi banyak tempat dipisah `|`, `;`, atau baris baru (regex `/[|;\n]+/`). Tiap bagian diproses `countriesInSegment`, hasil digabung tanpa duplikat.
// Parameter: `location` (bukan string = daftar kosong). Nilai kembali: array nama negara (kosong bila hanya "Remote"/"Worldwide"). Tanpa efek samping.
/**
 * Negara lowongan dari kolom `location` baris `jobs`. Lokasi bisa berisi beberapa tempat ("Remote, Canada; Remote, United
 * States", "San Francisco, CA | Seattle, WA") dan penanda cara kerja ("Indonesia, Remote"). Kosong bila tidak ada
 * negara yang pasti ("Remote", "Worldwide").
 */
export function countriesFromJobLocation(location: unknown): string[] {
  if (typeof location !== 'string') return []
  const out: string[] = []
  for (const segment of location.split(/[|;\n]+/)) {
    for (const c of countriesInSegment(segment.trim())) if (!out.includes(c)) out.push(c)
  }
  return out
}

// LOCATION_TRIGGER: regex penangkap frasa "berbasis di ..." di deskripsi. Bagian-bagian: (1) kata pemicu (based, located, reside(s/d), residing, resident(s), living, live, hiring, candidate(s), applicant(s), eligible, berdomisili, domisili, berlokasi, penempatan, ditempatkan);
// (2) `[^.\n]{0,40}?` = hingga 40 karakter apa pun selain titik/baris baru (malas); (3) kata depan (in, within, on, from, across, di); (4) `\s+([^.\n;:()]{1,60})` = grup 1: teks tempat (1 sampai 60 karakter tanpa titik, baris baru, titik koma, titik dua, kurung). Flag `g` dan `i`.
/** Kata pembuka frasa "berbasis di / berlokasi di" dalam bahasa Inggris dan Indonesia. */
const LOCATION_TRIGGER =
  /\b(?:based|located|reside[sd]?|residing|residents?|living|live|hiring|candidates?|applicants?|eligible|berdomisili|domisili|berlokasi|penempatan|ditempatkan)\b[^.\n]{0,40}?\b(?:in|within|on|from|across|di)\b\s+([^.\n;:()]{1,60})/gi

// countryFromDescription: mencari negara dari frasa lokasi di deskripsi. Dipakai hanya bila kolom `location` tidak memuat negara.
//
// Parameter: `description`. Nilai kembali: `{ country, quote }` atau `null`.
// Langkah: (1) deskripsi harus string; (2) reset `lastIndex` regex global; (3) untuk tiap kecocokan `LOCATION_TRIGGER`, pecah teks tempat menjadi kata dan bersihkan tanda baca di tepi (`/^[^\p{L}]+|[^\p{L}.]+$/gu`: buang karakter bukan huruf di awal dan bukan-huruf-bukan-titik di akhir; `\p{L}` = huruf Unicode apa pun, flag `u`);
// (4) coba rentang 3, 2, lalu 1 kata mulai dari tiap posisi; lewati rentang pendek (<= 3 karakter) yang bukan huruf besar semua ("us" kata ganti tidak dianggap Amerika Serikat); (5) rentang pertama yang dikenali `countryFromLocation` menjadi hasil beserta kutipan (maks 80 karakter).
/**
 * Negara dari frasa lokasi di deskripsi ("This role is remote-first and ideally based on the East Coast of the US" ->
 * United States). Dipakai hanya bila kolom `location` tidak memuat negara. Singkatan pendek ("US", "UK") hanya dihitung
 * bila ditulis huruf besar, supaya "us" (kata ganti) tidak dikira Amerika Serikat.
 */
export function countryFromDescription(description: unknown): { country: string; quote: string } | null {
  if (typeof description !== 'string' || !description.trim()) return null
  LOCATION_TRIGGER.lastIndex = 0
  for (const m of description.matchAll(LOCATION_TRIGGER)) {
    const words = m[1].split(/\s+/).map((w) => w.replace(/^[^\p{L}]+|[^\p{L}.]+$/gu, '')).filter(Boolean)
    for (let i = 0; i < words.length; i++) {
      for (let len = 3; len >= 1; len--) {
        const span = words.slice(i, i + len).join(' ')
        if (!span || (span.length <= 3 && span !== span.toUpperCase())) continue
        const c = countryFromLocation(span)
        if (c) return { country: c, quote: m[0].replace(/\s+/g, ' ').trim().slice(0, 80) }
      }
    }
  }
  return null
}

// normalizeApplicantCountry: mengubah negara pelamar ke nama kanonik ("indonesia" menjadi "Indonesia"); null bila kosong atau tidak dikenal.
/** Negara pelamar dalam nama kanonik ("indonesia" -> "Indonesia"); null bila kosong atau bukan negara yang dikenal. */
export function normalizeApplicantCountry(country: unknown): string | null {
  if (typeof country !== 'string' || !country.trim()) return null
  return countryFromLocation(country.trim())
}

// listCountries: menyusun daftar untuk kalimat: maksimal tiga negara pertama; satu = "A"; lebih = "A, B dan C" (`slice(0, -1)` = semua kecuali terakhir).
/** Daftar singkat untuk kalimat: "A", "A dan B", "A, B, dan C"; lebih dari tiga dipotong. */
function listCountries(countries: string[]): string {
  const shown = countries.slice(0, 3)
  if (shown.length === 1) return shown[0]
  return `${shown.slice(0, -1).join(', ')} dan ${shown[shown.length - 1]}`
}

/**
 * explainCountryBound: fungsi utama: apakah kartu terikat negara perlu tampil untuk lowongan ini, dan mengapa.
 *
 * Parameter: `job` (location, description; boleh null), `applicantCountry` (negara di Pengaturan Otomasi atau diturunkan dari Profil). Nilai kembali: `{ relevant: true, reason }` atau `{ relevant: false }`.
 *
 * Langkah kerja:
 * 1. Deskripsi dan negara pelamar dinormalkan.
 * 2. Negara lowongan: dari kolom `location`; bila kosong, dari frasa di deskripsi (`viaDescription`).
 * 3. Bila ada negara lowongan dan negara pelamar BUKAN salah satunya (atau kosong): tambahkan alasan "Ditanya karena lowongan ini di X, sedangkan negaramu Y." (atau "... belum terisi di Profil atau Pengaturan Agen"); versi deskripsi menyertakan kutipan.
 * 4. Cari penyebutan visa/izin kerja/kewarganegaraan di deskripsi; bila ada, tambahkan alasan ("Ditanya karena deskripsi lowongan menyebut ..." atau "Deskripsi lowongan juga menyebut ..." bila sudah ada alasan lain).
 * 5. Ada minimal satu alasan = relevan (alasan digabung spasi); tidak ada = tidak relevan (kartu dibuang).
 * Efek samping: tidak ada. Kalau diubah: mengubah syarat `sameCountry` mengubah kapan pelamar lokal tetap ditanya visa.
 */
/**
 * Apakah kartu yang terikat negara perlu tampil untuk lowongan ini, dan mengapa. `applicantCountry` adalah negara di
 * Pengaturan Otomasi atau diturunkan dari lokasi Profil (mergeProfileIntoSettings).
 */
export function explainCountryBound(job: JobFacts | null | undefined, applicantCountry: unknown): CountryBoundVerdict {
  const description = typeof job?.description === 'string' ? job.description : ''
  const applicant = normalizeApplicantCountry(applicantCountry)

  // `let` karena bisa diganti hasil dari deskripsi di baris-baris berikut.
  let jobCountries = countriesFromJobLocation(job?.location)
  let viaDescription: { country: string; quote: string } | null = null
  if (jobCountries.length === 0) {
    viaDescription = countryFromDescription(description)
    if (viaDescription) jobCountries = [viaDescription.country]
  }

  const reasons: string[] = []
  if (jobCountries.length > 0) {
    const where = listCountries(jobCountries)
    const sameCountry = applicant !== null && jobCountries.includes(applicant)
    if (!sameCountry) {
      // Ekor kalimat bergantung pada negara pelamar: bila ada ("sedangkan negaramu X.") bila kosong (", dan negaramu belum terisi...").
      const tail = applicant
        ? `, sedangkan negaramu ${applicant}.`
        : ', dan negaramu belum terisi di Profil atau Pengaturan Agen.'
      reasons.push(
        viaDescription
          ? `Ditanya karena deskripsi lowongan menyebut lokasi di ${where} ("${viaDescription.quote}")${tail}`
          : `Ditanya karena lowongan ini di ${where}${tail}`
      )
    }
  }

  const mention = findImmigrationMention(description, applicant)
  if (mention) {
    const text = `deskripsi lowongan menyebut ${MENTION_LABEL[mention.kind]} ("${mention.quote}")`
    // Bila sudah ada alasan negara, kalimat disambung "juga menyebut"; bila belum, kalimat berdiri sendiri "Ditanya karena ...". Template literal memakai `${...}` untuk menyisipkan nilai.
    reasons.push(reasons.length > 0 ? `Deskripsi lowongan juga menyebut ${MENTION_LABEL[mention.kind]} ("${mention.quote}").` : `Ditanya karena ${text}.`)
  }

  return reasons.length > 0 ? { relevant: true, reason: reasons.join(' ') } : { relevant: false }
}
