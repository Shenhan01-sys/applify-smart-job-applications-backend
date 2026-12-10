/**
 * services/apply-channel.ts: penentu "kanal lamaran" sebuah lowongan, ditambah kumpulan pembantu URL dan email.
 *
 * PERAN FILE
 * Untuk satu lowongan (baris tabel `jobs`), file ini memutuskan lewat jalur mana Applify melamar:
 * - `public_ats`   : formulir ATS publik (Greenhouse, Lever, dan sejenisnya). Biasanya diisi worker headless (Playwright);
 *                   ATS yang hampir selalu menampilkan CAPTCHA langsung diserahkan ke Ekstensi Browser.
 * - `email_direct`: ada alamat email rekruter; dikirim lewat Gmail setelah persetujuan.
 * - `auth_portal` : portal yang butuh login pelamar (JobStreet, Glints, Kalibrr, Dealls, LinkedIn, ...). Dikerjakan Ekstensi
 *                   Browser di browser pengguna, atau manual (LinkedIn selalu manual).
 * - `external_web`: sisanya (situs karier perusahaan, Google Form, WhatsApp, Portal Uji Applify).
 * Hasilnya objek `ChannelClassification` (kanal + bendera boleh-tidaknya worker/ekstensi/email + alasan Bahasa Indonesia).
 * Dari klasifikasi itu `approvalDispatchTarget` menurunkan target saat pengguna menekan Setujui: 'worker', 'extension',
 * 'email_direct', atau 'manual'. Sisa isi file adalah pembantu kecil: sanitasi URL, pengenal host (LinkedIn, ATS, Google Form,
 * WhatsApp, media sosial), serta pengambil URL dan email dari teks deskripsi lowongan.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/jobs.ts, rute GET /:id/channel (prefix /api/jobs): memanggil `resolveApplyChannel`, hasilnya dikirim ke frontend
 *   untuk menampilkan jalur lamaran sebelum pengguna menekan Lamar.
 * - api/routes/approval.ts (prefix /api/approvals): POST / (membuat persetujuan) memanggil `decideApprovalDispatch` lalu
 *   `approvalChannelColumn` untuk mengisi kolom `approval_requests.apply_channel`; POST /:id/approve (Setujui) memanggil
 *   `decideApprovalDispatch` untuk memutuskan antrean worker atau ekstensi.
 * - Dipakai service lain: services/applied-status.ts (api/routes/jobs.ts), services/extension-consent.ts dan
 *   services/rerun-guard.ts (api/routes/approval.ts), services/extension-queue.ts dan services/extension-runner.ts
 *   (api/routes/extension.ts; extension-runner juga api/routes/extension-agent.ts), services/extension-planner.ts,
 *   services/job-ingest.service.ts, services/job-safety.service.ts, services/page-host.ts, services/off-portal-*.ts,
 *   services/public-url-dns.service.ts, services/qr-decoder.service.ts.
 * - File ini memanggil: services/email-address.ts (`isValidApplyEmail`), services/private-job-access.ts (baca `jobs` dan
 *   cek visibilitas), dan services/domain-manifest.generated.ts (daftar domain).
 * - Daftar domain dihasilkan dari shared/domains.json lewat scripts/sync-domains.mjs (jangan diedit tangan); worker dan ekstensi
 *   punya salinan yang dibangkitkan dari sumber yang sama. Frontend punya salinan logika di
 *   applify-smart-job-applications/src/lib/applyChannel.ts (dijaga tests/extension-first-ats.test.ts).
 * - Worker (../worker) dan ekstensi tidak mengimpor file ini; hanya komentar mereka yang menyebut namanya.
 *
 * ANALOGI LARAVEL
 * Mirip sebuah Service/Strategy class yang menerima model `Job` dan mengembalikan DTO keputusan. `classifyJobChannel` adalah
 * pohon if-else di dalam satu method; `resolveApplyChannel` adalah method yang query Eloquent dulu (`Job::find`) lalu memanggilnya.
 * `GET /:id/channel` di Fastify setara `Route::get('/jobs/{id}/channel', ...)` di routes/api.php.
 *
 * DAFTAR ISI
 * - Tipe: ApplyChannel, JobChannelInput, ChannelClassification, ApprovalDispatchTarget.
 * - Daftar domain: EXTENSION_HOST_DOMAINS, CORPORATE_COMPLEX_ATS_DOMAINS, AUTH_PORTAL_DOMAINS, EXTENSION_FIRST_ATS.
 * - Pembantu URL: sanitizeHttpUrl, isPublicHttpUrl, hostMatchesDomain, isLinkedInUrl, isExtensionUrl, isPublicAtsUrl, isWhatsAppUrl,
 *   isGoogleFormUrl, isTestPortalUrl, detectSocialPostPlatform, extensionFirstPlatform.
 * - Pengambil teks: extractUrlsFromText, extractPublicAtsUrl, extractApplyEmail.
 * - Keputusan: classifyJobChannel, routesToExtension, approvalDispatchTarget, approvalChannelColumn.
 * - Akses DB: resolveApplyChannel, priorCaptchaBlock, decideApprovalDispatch.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa urutan pengecekan di `classifyJobChannel` penting? Pengecekan dijalankan dari atas ke bawah dan yang pertama cocok
 *    menang: LinkedIn, Portal Uji, ATS publik, email, portal login, WhatsApp, Google Form, lalu situs lain. Contoh akibatnya:
 *    lowongan di portal login yang deskripsinya memuat email rekruter jatuh ke `email_direct`, bukan `auth_portal`, karena cek
 *    email ada SEBELUM cek portal. Alasan pastinya tidak tercatat di kode; kemungkinan email dianggap jalur paling langsung (dugaan).
 * 2. Kenapa ATS tertentu (Ashby, Lever, SmartRecruiters) langsung ke ekstensi? Keputusan Hans 3 Des 2026 (REQ-061): browser headless
 *    worker sering terhenti CAPTCHA di sana, jadi browser asli pengguna dipakai dan pengguna menyelesaikan CAPTCHA sendiri. Tidak ada
 *    penyelesai CAPTCHA di kode.
 * 3. Kenapa LinkedIn manual-only? Kebijakan keamanan akun: worker dan ekstensi tidak dijalankan di domain LinkedIn.
 * 4. Apa yang terjadi bila database error saat memutuskan target? `decideApprovalDispatch` menelan galat dan memilih 'worker'
 *    (perilaku lama), supaya pembuatan persetujuan tidak gagal.
 */
// `isValidApplyEmail` (email-address.ts): pemeriksa alamat email ketat berbentuk type guard (`value is string`), mirip
// aturan validasi `email` di Laravel.
import { isValidApplyEmail } from './email-address.js'
// private-job-access.ts: `selectJobWithVisibility` = query tabel `jobs` yang otomatis mengambil kolom `visibility, created_by`
// bila ada; `isJobAccessibleToUser` = lowongan privat hanya boleh dibuka pembuatnya.
import { isJobAccessibleToUser, selectJobWithVisibility } from './private-job-access.js'

/**
 * ApplyChannel: empat kanal lamaran (union type string literal, hanya salah satu nilai ini yang sah).
 * - 'public_ats': formulir ATS publik (dapat diisi worker; atau langsung ekstensi untuk ATS rawan CAPTCHA).
 * - 'email_direct': lamaran lewat email rekruter.
 * - 'auth_portal': portal yang butuh login pengguna (ekstensi browser) termasuk LinkedIn (manual saja).
 * - 'external_web': situs lain (karier perusahaan, Google Form, WhatsApp, Portal Uji).
 * Kalau diubah: menambah nilai baru harus diikuti penanganan di `classifyJobChannel`, frontend (applyChannel.ts), dan tampilan
 * yang membaca kanal.
 */
/**
 * Klasifikasi kanal lamaran untuk satu lowongan (`jobs` row).
 *
 * Tujuan Stage 1 (split-channel routing):
 *   - Jujur sejak awal sebelum pengguna menekan Apply: mana lowongan ATS publik (bisa diisi worker headless),
 *     mana lowongan email langsung (`email_apply` Gmail), mana portal butuh login pengguna (`auth_portal`:
 *     ekstensi browser Chrome/Edge), dan mana LinkedIn (wajib manual-only).
 *   - Jika `external_url` menunjuk ke agregator/portal/situs karier tetapi deskripsi memuat tautan ATS publik
 *     langsung (`boards.greenhouse.io`, `jobs.lever.co`, `jobs.ashbyhq.com`, dll.) atau email rekruter valid,
 *     kanal dapat ditingkatkan ke tautan/email langsung tersebut.
 */
export type ApplyChannel = 'public_ats' | 'email_direct' | 'auth_portal' | 'external_web'

/**
 * Masukan `classifyJobChannel`: sebagian kolom baris `jobs`. Semua properti opsional (`?`) dan boleh null supaya fungsi
 * tahan terhadap baris yang tidak lengkap. `platform` dan `platform_source` dua nama untuk label platform; `external_url`, `url`,
 * `apply_url` tiga kemungkinan sumber URL lamaran; `resolved_apply_url` URL ATS yang pernah ditemukan; `apply_email` email rekruter.
 * Catatan: `resolveApplyChannel` hanya mengambil kolom `id, platform_source, title, company, external_url, description` dari DB,
 * jadi jalur DB tidak pernah mengisi `url`, `apply_url`, `apply_email`, atau `resolved_apply_url`. Properti itu hanya terisi bila
 * pemanggil memberi baris sendiri ke `classifyJobChannel`.
 */
export interface JobChannelInput {
  id?: string | null  // id lowongan
  platform?: string | null  // label platform
  platform_source?: string | null  // nama lain untuk label platform
  external_url?: string | null  // URL eksternal lowongan (sumber utama URL lamaran)
  url?: string | null  // URL alternatif
  apply_url?: string | null  // URL lamaran langsung
  apply_email?: string | null  // email rekruter
  resolved_apply_url?: string | null  // URL ATS publik yang pernah ditemukan
  description?: string | null  // teks deskripsi (dipindai untuk tautan ATS atau email rekruter)
}

/**
 * Hasil klasifikasi (satu objek keputusan).
 * - channel: salah satu ApplyChannel. platform: label platform (teks bebas, huruf kecil).
 * - applyUrl: URL lamaran utama yang sudah disanitasi, atau null. resolvedApplyUrl: URL ATS publik yang ditemukan, atau null.
 * - applyEmail: email rekruter bila ada.
 * - autoWorkerSupported: worker headless boleh mengisi formulir ini sendiri.
 * - emailApplySupported: bisa dikirim lewat Gmail. extensionSupported: host bisa dibuka Ekstensi Browser.
 * - manualOnly: hanya boleh dilamar manual (tidak ada worker maupun ekstensi).
 * - experimentalExtension?: ATS korporasi kompleks (Workday, iCIMS, Taleo, SuccessFactors) bersifat eksperimental di ekstensi.
 * - extensionFirst?: true: ATS rawan CAPTCHA yang langsung ke ekstensi (tipe `true` = hanya boleh bernilai true atau tidak ada).
 * - reason: penjelasan Bahasa Indonesia yang ditampilkan ke pengguna.
 * Kalau diubah: bendera di sini yang dibaca `routesToExtension` dan `approvalDispatchTarget`; salah satunya keliru memindahkan
 * lowongan ke jalur yang salah.
 */
export interface ChannelClassification {
  channel: ApplyChannel  // kanal hasil keputusan
  platform: string  // label platform (huruf kecil)
  applyUrl: string | null  // URL lamaran utama yang sudah disanitasi, atau null
  resolvedApplyUrl: string | null  // URL ATS publik yang ditemukan, atau null
  applyEmail: string | null  // email rekruter bila ada
  autoWorkerSupported: boolean  // worker headless boleh mengisi formulir sendiri
  emailApplySupported: boolean  // bisa dikirim lewat Gmail
  extensionSupported: boolean  // host bisa dibuka Ekstensi Browser
  manualOnly: boolean  // hanya boleh dilamar manual
  /** E2E-07: True untuk ATS korporasi kompleks (Workday/iCIMS/Taleo/SuccessFactors) yang bersifat eksperimental di ekstensi. */
  experimentalExtension?: boolean
  /**
   * REQ-061: ATS publik rawan CAPTCHA (Ashby, Lever, SmartRecruiters) yang langsung dikerjakan Ekstensi Browser tanpa
   * percobaan worker lebih dulu. `autoWorkerSupported` ikut false supaya `routesToExtension` memilih ekstensi.
   */
  extensionFirst?: true
  reason: string  // alasan berbahasa Indonesia untuk ditampilkan ke pengguna
}

// Impor ini berada di tengah file (bukan di atas). Di ES module, `import` selalu diangkat (hoisted) dan dijalankan lebih dulu,
// jadi letaknya tidak berpengaruh pada perilaku, hanya pada keterbacaan.
// Daftar domain dari domain-manifest.generated.ts (dibangkitkan dari shared/domains.json): `EXTENSION_LOGIN_PORTAL_DOMAINS` = portal
// login yang diisi ekstensi, `KNOWN_ATS_DOMAINS` = semua ATS dikenal, `OTHER_AUTH_PORTAL_DOMAINS` = portal login lain yang tidak
// didukung ekstensi, `PUBLIC_ATS_DOMAINS` = ATS publik.
import {
  EXTENSION_LOGIN_PORTAL_DOMAINS,  // portal login yang diisi ekstensi
  KNOWN_ATS_DOMAINS,  // semua ATS yang dikenal
  OTHER_AUTH_PORTAL_DOMAINS,  // portal login lain (tidak didukung ekstensi)
  PUBLIC_ATS_DOMAINS,  // ATS publik
} from './domain-manifest.generated.js'

// Re-export: meneruskan dua konstanta itu supaya file lain cukup mengimpor dari apply-channel.js.
export { EXTENSION_LOGIN_PORTAL_DOMAINS, PUBLIC_ATS_DOMAINS }

/**
 * EXTENSION_HOST_DOMAINS: gabungan domain portal login dan ATS dikenal (spread `[...a, ...b]` menyalin isi dua array ke satu
 * array baru). Tipe `readonly string[]` = array yang tidak boleh diubah isinya. Dipakai `isExtensionHost`/`isExtensionUrl`.
 * Kalau diubah: host yang tidak ada di sini tidak bisa diberi izin oleh ekstensi, jadi lowongannya tidak akan diantre ke
 * `extension_apply`.
 */
/**
 * Host yang benar-benar bisa dibuka dan diisi Ekstensi Browser: portal login (JobStreet, Glints, Kalibrr,
 * Dealls) dan ATS dikenal. Daftarnya sama dengan `optional_host_permissions` di extension/manifest.json (keduanya
 * dibangkitkan dari shared/domains.json). Host di luar daftar ini tidak bisa diberi izin oleh ekstensi, jadi
 * lowongannya tidak boleh dikirim ke antrean `extension_apply`.
 */
export const EXTENSION_HOST_DOMAINS: readonly string[] = [...EXTENSION_LOGIN_PORTAL_DOMAINS, ...KNOWN_ATS_DOMAINS]

/**
 * CORPORATE_COMPLEX_ATS_DOMAINS: ATS korporasi multi-langkah. `as const` membuat array menjadi tuple read-only dengan tipe
 * literal ("myworkdayjobs.com" dan seterusnya), bukan sekadar string[]. Dipakai `isCorporateComplexAtsHost` untuk
 * menandai lowongan sebagai eksperimental.
 */
/**
 * E2E-07: ATS korporasi multi-langkah / Shadow DOM tertutup yang tumpang tindih antara daftar ATS dikenal
 * dan portal autentikasi di shared/domains.json. Tetap didukung ekstensi, namun diberi tanda eksperimental
 * dan anjuran melamar manual bila formulir gagal diisi penuh.
 */
export const CORPORATE_COMPLEX_ATS_DOMAINS = [
  'myworkdayjobs.com',  // Workday (host halaman karier)
  'workday.com',  // Workday (domain utama)
  'icims.com',  // iCIMS
  'taleo.net',  // Taleo (Oracle)
  'successfactors.com',  // SAP SuccessFactors
  'successfactors.eu',  // SAP SuccessFactors (domain Eropa)
] as const

/**
 * Apakah `hostname` termasuk ATS korporasi kompleks (atau subdomainnya). Hostname kosong = false. `Boolean(hostname) && ...`
 * memastikan hasil selalu boolean. Memanggil `hostMatchesDomain` yang didefinisikan lebih bawah (function declaration di-hoist).
 */
export function isCorporateComplexAtsHost(hostname: string): boolean {
  return Boolean(hostname) && hostMatchesDomain(hostname, CORPORATE_COMPLEX_ATS_DOMAINS)  // host tidak kosong dan cocok dengan salah satu domain (subdomain ikut)
}

/**
 * Semua domain portal yang butuh login: linkedin.com, portal login yang diisi ekstensi, dan portal login lain. `...` = spread.
 * Dipakai `classifyJobChannel` untuk mengenali portal lewat host.
 */
export const AUTH_PORTAL_DOMAINS = [
  'linkedin.com',  // LinkedIn (manual saja)
  ...EXTENSION_LOGIN_PORTAL_DOMAINS,  // portal login yang diisi ekstensi
  ...OTHER_AUTH_PORTAL_DOMAINS,  // portal login lain
] as const

/**
 * Label platform (kolom `platform`/`platform_source` di `jobs`) yang dianggap portal login. `Set` untuk pengecekan `.has()` cepat.
 * Ini daftar LABEL, sedangkan AUTH_PORTAL_DOMAINS daftar HOST; `classifyJobChannel` memakai keduanya (cocok salah satu cukup).
 */
const AUTH_PORTAL_PLATFORMS = new Set([
  'linkedin',  // LinkedIn
  'jobstreet',  // JobStreet
  'kalibrr',  // Kalibrr
  'glints',  // Glints
  'karir',  // Karir.com
  'dealls',  // Dealls
  'techinasia',  // Tech in Asia
  'workday',  // Workday
  'indeed',  // Indeed
  'glassdoor',  // Glassdoor
])

/**
 * Label platform ATS publik yang diisi worker. Teamtailor dan Manatal ditambahkan lewat REQ-059 (formulir publik tanpa login dan
 * tanpa CAPTCHA terlihat); komentar STATUS di dalam daftar menjelaskannya. Label ini hanya dipakai bila URL belum dikenali sebagai
 * ATS lewat host (lihat kondisi di `classifyJobChannel`).
 */
const PUBLIC_ATS_PLATFORMS = new Set([
  'greenhouse',  // Greenhouse
  'lever',  // Lever
  'ashby',  // Ashby
  'workable',  // Workable
  'smartrecruiters',  // SmartRecruiters
  'recruitee',  // Recruitee
  'breezy',  // Breezy HR
  'bamboohr',  // BambooHR
  // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/apply-channel-req059.test.ts) | E2E BELUM
  // Teamtailor dan Manatal: formulir publik tanpa login dan tanpa CAPTCHA terlihat; worker lebih dulu, ekstensi cadangan
  // (decideApprovalDispatch mengalihkan ke ekstensi bila worker pernah tertahan CAPTCHA). Domainnya di shared/domains.json.
  'teamtailor',
  'manatal',  // Manatal
])

/**
 * Bagian lokal email (sebelum @) yang diabaikan karena bukan alamat rekruter: noreply, support, privacy, abuse, dan sejenisnya.
 * Pencocokan memakai persis sama (bukan "mengandung"), huruf kecil.
 */
const IGNORED_EMAIL_LOCAL = new Set([
  'noreply',  // balasan otomatis, tidak dibaca manusia
  'no-reply',  // ejaan lain dari noreply
  'donotreply',  // do-not-reply tanpa tanda hubung
  'do-not-reply',  // do-not-reply dengan tanda hubung
  'mailer-daemon',  // server surat otomatis (pesan pantulan)
  'notification',  // pemberitahuan sistem
  'notifications',  // pemberitahuan sistem (jamak)
  'support',  // dukungan pelanggan, bukan rekruter
  'privacy',  // urusan privasi
  'security',  // urusan keamanan
  'abuse',  // laporan penyalahgunaan
])

/**
 * Domain email yang diabaikan (contoh example.com, sentry.io, w3.org, schema.org): biasanya muncul sebagai contoh atau jejak
 * teknis di deskripsi, bukan email rekruter. Subdomainnya juga diabaikan (lihat `extractApplyEmail`).
 */
const IGNORED_EMAIL_DOMAINS = [
  'example.com',  // domain contoh di dokumentasi
  'example.org',  // domain contoh di dokumentasi
  'example.net',  // domain contoh di dokumentasi
  'sentry.io',  // pelacak galat Sentry (muncul di skrip halaman)
  'wixpress.com',  // layanan Wix (alamat teknis)
  'w3.org',  // standar W3C (muncul di markup halaman)
  'schema.org',  // skema Schema.org (muncul di markup halaman)
]

/**
 * EXTENSION_FIRST_ATS: daftar ATS yang langsung ke ekstensi. Tiap elemen `{ platform, label, hosts }`; `hosts` adalah NAMA HOST
 * persis (bukan pencocokan akhiran). Tipe `ReadonlyArray<{ ... }>` = array read-only berisi objek berbentuk itu.
 * Kalau diubah: menambah host membuat lamaran ke host itu tidak lagi dicoba worker lebih dulu; salinan frontend
 * (src/lib/applyChannel.ts) wajib disamakan (tests/extension-first-ats.test.ts menjaga keduanya).
 */
// STATUS REQ-061: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-first-ats.test.ts) | E2E BELUM
/**
 * REQ-061 (keputusan Hans, 3 Des 2026): lamaran ke ATS yang hampir selalu menampilkan CAPTCHA ke browser headless worker
 * langsung dikerjakan Ekstensi Browser (browser asli pengguna), tanpa percobaan worker yang berakhir `captcha_blocked` lalu
 * dialihkan ke ekstensi juga. Pengguna menyelesaikan CAPTCHA sendiri bila masih muncul. Tidak ada penyelesai atau
 * penghindar CAPTCHA di sini. Bukti production 3 Des 2026: Ashby (ElevenLabs), Lever, dan SmartRecruiters mencatat
 * `captcha_blocked` di `application_logs`.
 *
 * Satu-satunya tempat daftar ini. Mengubah daftar = menambah atau menghapus host di bawah, lalu samakan salinan frontend
 * (`src/lib/applyChannel.ts`, dijaga tests/extension-first-ats.test.ts). Pencocokan memakai NAMA HOST PERSIS, bukan label
 * `platform`: baris production berlabel `off_portal_caption` juga berhost Ashby, Lever, dan SmartRecruiters. Greenhouse,
 * Workable, Breezy, Teamtailor, dan formulir publik umum tetap worker lebih dulu.
 */
export const EXTENSION_FIRST_ATS: ReadonlyArray<{ platform: string; label: string; hosts: readonly string[] }> = [
  { platform: 'ashby', label: 'Ashby', hosts: ['jobs.ashbyhq.com', 'jobs.board.ashbyhq.com'] },  // Ashby: dua host lowongan
  { platform: 'lever', label: 'Lever', hosts: ['jobs.lever.co', 'jobs.eu.lever.co'] },  // Lever: host global dan Eropa
  { platform: 'smartrecruiters', label: 'SmartRecruiters', hosts: ['jobs.smartrecruiters.com', 'careers.smartrecruiters.com'] },  // SmartRecruiters: host lowongan dan karier
]

/**
 * EXTENSION_FIRST_HOSTS: daftar datar semua host dari EXTENSION_FIRST_ATS (`flatMap` = untuk tiap ATS ambil `hosts` lalu ratakan).
 * Di kode non-tes tidak ada yang memakainya; hanya tests/extension-first-ats.test.ts (pemeriksa kesamaan dengan salinan frontend).
 */
/** Semua host di `EXTENSION_FIRST_ATS` (huruf kecil). */
export const EXTENSION_FIRST_HOSTS: readonly string[] = EXTENSION_FIRST_ATS.flatMap((ats) => ats.hosts)

/**
 * Mengenali ATS rawan CAPTCHA dari sebuah URL.
 * Parameter: `rawUrl` (unknown: apa saja). Nilai kembali: 'ashby' | 'lever' | 'smartrecruiters', atau null.
 * Langkah kerja: (1) pastikan string tidak kosong; (2) parse dengan `new URL`; (3) tolak protokol selain http/https;
 * (4) ambil hostname huruf kecil dan buang titik di ujung; (5) cari ATS yang `hosts`-nya memuat host itu persis.
 * Kasus tepi: URL tidak valid melempar galat pada `new URL`, ditangkap `catch` menjadi null.
 * Kalau diubah: bila pencocokan diganti "endsWith" atau "includes", subdomain tak terkait (mis. situs lain yang menumpang domain
 * sama) ikut dianggap ATS rawan CAPTCHA.
 */
/** Nama platform ATS rawan CAPTCHA untuk URL lamaran ini ('ashby' | 'lever' | 'smartrecruiters'), atau null. */
export function extensionFirstPlatform(rawUrl: unknown): string | null {
  const safe = typeof rawUrl === 'string' ? rawUrl.trim() : ''  // ambil teks bersih; bukan string menjadi kosong
  if (!safe) return null  // kosong: bukan ATS yang dikenal
  // `let host` dideklarasikan di luar `try` agar bisa dipakai sesudah blok try/catch. Variabel `u` hanya hidup di dalam `try`.
  let host = ''
  try {  // coba urai URL
    const u = new URL(safe)  // objek URL hasil urai
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null  // hanya http dan https
    // `.replace(/\.+$/, '')`: regex `\.+$` = satu atau lebih titik di UJUNG string (`$`); dihapus. Menangani hostname bentuk FQDN
    // seperti "jobs.lever.co." (titik di akhir).
    host = u.hostname.toLowerCase().replace(/\.+$/, '')
  // Optional catch binding (tanpa variabel): galat parse URL tidak dipakai, cukup dijadikan null.
  } catch {
    return null  // URL tidak bisa diurai: null
  }
  // `.find(...)` mengembalikan objek ATS pertama yang hostnya cocok atau undefined; `?.platform` mengambil nama platform dengan aman
  // dan `?? null` mengubah undefined menjadi null.
  return EXTENSION_FIRST_ATS.find((ats) => ats.hosts.includes(host))?.platform ?? null
}

/**
 * Apakah URL ini ATS rawan CAPTCHA (true bila `extensionFirstPlatform` tidak null). Dipakai `classifyJobChannel`.
 */
export function isExtensionFirstUrl(rawUrl: unknown): boolean {
  return extensionFirstPlatform(rawUrl) !== null  // ATS rawan CAPTCHA bila hasilnya bukan null
}

/**
 * Apakah `hostname` sama dengan salah satu domain atau subdomain dari domain itu.
 * Parameter: `hostname`, `domains` (daftar domain tanpa "www"). Nilai kembali: boolean.
 * Langkah kerja: huruf kecil dan buang awalan "www." (regex `/^www\./`: `^` awal string, `www` huruf, `\.` titik literal);
 * host kosong = false; true bila `host === d` atau `host` berakhiran `.d` (`endsWith`).
 * Contoh: "jobs.lever.co" cocok domain "lever.co"; "notlever.co" TIDAK cocok karena harus ada titik sebelum domain.
 * Kalau diubah: bila `endsWith(`.${d}`)` diganti `endsWith(d)`, "notlever.co" ikut cocok (celah keamanan: host mirip).
 */
export function hostMatchesDomain(hostname: string, domains: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '')  // huruf kecil, tanpa awalan `www.`
  if (!host) return false  // host kosong: tidak cocok
  return domains.some((d) => host === d || host.endsWith(`.${d}`))  // sama persis dengan domain, atau berakhir `.domain` (subdomain)
}

/**
 * Membersihkan URL: hanya mengembalikan URL http(s) yang valid dalam bentuk ternormalisasi.
 * Parameter: `raw` (unknown). Nilai kembali: string URL (hasil `new URL(...).toString()`), atau null.
 * Kasus tepi: bukan string, kosong, bukan http/https (mis. `javascript:` atau `file:`), atau tidak bisa di-parse menjadi null.
 * `toString()` menormalkan bentuk (mis. host huruf kecil, menambah garis miring akhir pada URL tanpa path).
 * Kalau diubah: melonggarkan protokol memungkinkan URL berbahaya masuk ke database dan dibuka pengguna.
 */
export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null  // bukan string: null
  const trimmed = raw.trim()  // buang spasi di pinggir
  if (!trimmed) return null  // kosong: null
  try {  // coba urai URL
    const u = new URL(trimmed)  // objek URL hasil urai
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null  // hanya http dan https
    return u.toString()  // kembalikan bentuk ternormalisasi
  } catch {  // gagal urai
    return null  // kembalikan null
  }
}

// NON_PUBLIC_HOST_SUFFIXES: akhiran nama host yang menandakan jaringan lokal/internal; host sama dengan akhiran itu atau berakhir
// `.<akhiran>` ditolak oleh `isPublicHttpUrl`.
/** Akhiran nama host yang tidak pernah menjadi situs lowongan publik (jaringan lokal atau internal). */
const NON_PUBLIC_HOST_SUFFIXES = ['localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'corp', 'home', 'home.arpa']

/**
 * Apakah `raw` URL situs publik yang pantas disimpan sebagai tautan lowongan (perlindungan awal terhadap SSRF).
 * Parameter: `raw` (unknown). Nilai kembali: boolean.
 * Langkah kerja:
 * 1. `sanitizeHttpUrl` harus lolos (http/https valid).
 * 2. Tolak bila URL memuat username atau password (`https://user:pass@host`).
 * 3. Ambil host huruf kecil tanpa titik akhir; tolak bila kosong atau diawali "[" (IPv6 literal).
 * 4. Pecah per titik; tolak bila hanya satu label (mis. "intranet").
 * 5. Tolak bila label terakhir tidak mengandung huruf (artinya IP literal, mis. "127.0.0.1").
 * 6. Tolak bila host sama atau berakhiran akhiran jaringan lokal (localhost, local, internal, corp, ...).
 * Keterbatasan: hanya membaca teks URL. Nama domain publik yang di DNS mengarah ke IP privat tidak terdeteksi di sini; itu
 * dilengkapi services/public-url-dns.service.ts yang memanggil fungsi ini lalu melakukan resolusi DNS.
 * Kalau diubah: bila langkah 5 dibuang, alamat seperti "http://127.0.0.1/" lolos sebagai "domain publik".
 */
/**
 * URL http(s) yang pantas disimpan sebagai tautan lowongan: berhost nama domain publik, tanpa kredensial
 * di URL, bukan IP literal (IPv4 dalam bentuk apa pun maupun IPv6), bukan `localhost`, dan bukan nama host
 * satu label atau berakhiran jaringan lokal/internal. Pemeriksaan ini hanya membaca teks URL; resolusi DNS
 * yang diarahkan ke IP privat tidak terdeteksi di sini.
 */
export function isPublicHttpUrl(raw: unknown): boolean {
  const safe = sanitizeHttpUrl(raw)  // URL bersih atau null
  if (!safe) return false  // tidak valid: bukan URL publik
  // Aman tanpa try/catch: `safe` sudah hasil `sanitizeHttpUrl`, jadi pasti URL valid.
  const u = new URL(safe)
  if (u.username || u.password) return false  // URL berisi username atau password: ditolak
  // `.replace(/\.+$/, '')`: buang titik di ujung nama host (bentuk FQDN).
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  if (!host || host.startsWith('[')) return false  // tanpa host, atau host IPv6 berkurung siku: ditolak
  const labels = host.split('.')  // pecah host menjadi label
  if (labels.length < 2) return false  // satu label saja (contoh nama intranet): ditolak
  // Regex `/[a-z]/` hanya mencari SATU huruf a-z di label terakhir (host sudah huruf kecil). Label akhir yang seluruhnya angka berarti
  // alamat IP, karena standar URL (WHATWG) mengubah bentuk IP seperti 0x7f.1 atau 2130706433 menjadi 127.0.0.1 sebelum sampai sini.
  // WHATWG URL menormalkan 0x7f.1 atau 2130706433 menjadi 127.0.0.1; label akhir tanpa huruf berarti IP literal.
  if (!/[a-z]/.test(labels[labels.length - 1])) return false
  return !NON_PUBLIC_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))  // tolak host yang berakhiran nama jaringan lokal atau internal
}

/**
 * Apakah host adalah portal login yang diisi ekstensi (JobStreet, Glints, Kalibrr, Dealls) atau subdomainnya. Dipakai di
 * `classifyJobChannel` untuk mencegah label ATS pada URL portal login mengirim lowongan ke worker.
 */
/** Host adalah portal login yang diisi ekstensi (JobStreet, Glints, Kalibrr, Dealls) atau subdomainnya. */
export function isLoginPortalHost(hostname: string): boolean {
  return hostMatchesDomain(hostname, EXTENSION_LOGIN_PORTAL_DOMAINS)  // cocokkan dengan domain portal login ekstensi
}

/**
 * Apakah host termasuk daftar yang bisa dibuka ekstensi (portal login + ATS dikenal).
 */
/** Host (atau subdomainnya) ada di daftar yang bisa dibuka ekstensi. */
export function isExtensionHost(hostname: string): boolean {
  return hostMatchesDomain(hostname, EXTENSION_HOST_DOMAINS)  // cocokkan dengan domain yang bisa dibuka ekstensi
}

/**
 * Apakah URL lamaran valid dan hostnya bisa dibuka ekstensi. Hasil false untuk URL tidak valid; LinkedIn tidak pernah masuk daftar.
 */
/** URL lamaran http(s) yang hostnya bisa dibuka ekstensi. LinkedIn tidak pernah masuk daftar. */
export function isExtensionUrl(rawUrl: unknown): boolean {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return false  // tidak valid: false
  return isExtensionHost(new URL(safe).hostname)  // host URL dicek ke daftar ekstensi
}

/**
 * Apakah host adalah linkedin.com atau subdomainnya (www.linkedin.com, id.linkedin.com, ...).
 */
export function isLinkedInHost(hostname: string): boolean {
  return hostMatchesDomain(hostname, ['linkedin.com'])  // cocok dengan linkedin.com atau subdomainnya
}

/**
 * Apakah `rawUrl` URL LinkedIn yang valid. Dipakai kebijakan manual-only di `classifyJobChannel` dan di
 * services/extension-planner.ts / extension-runner.ts untuk menolak auto-apply di LinkedIn.
 */
export function isLinkedInUrl(rawUrl: unknown): boolean {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return false  // tidak valid: false
  return isLinkedInHost(new URL(safe).hostname)  // host URL dicek ke LinkedIn
}

/**
 * Platform media sosial yang dikenali sebagai tautan postingan atau profil (bukan tautan lamaran).
 */
export type SocialPostPlatform = 'instagram' | 'x' | 'facebook' | 'threads' | 'tiktok' | 'linkedin_post'

/**
 * Nama tampilan tiap platform. `Record<SocialPostPlatform, string>` = objek yang WAJIB punya satu entri untuk tiap nilai tipe itu
 * (TypeScript menolak bila ada yang terlewat).
 */
export const SOCIAL_POST_PLATFORM_LABELS: Record<SocialPostPlatform, string> = {
  instagram: 'Instagram',  // Instagram
  x: 'X (Twitter)',  // X (dulu Twitter)
  facebook: 'Facebook',  // Facebook
  threads: 'Threads',  // Threads
  tiktok: 'TikTok',  // TikTok
  linkedin_post: 'LinkedIn',  // tautan postingan LinkedIn
}

/**
 * Mengenali tautan postingan atau profil media sosial.
 * Parameter: `rawUrl` (unknown). Nilai kembali: nama platform atau null.
 * Langkah kerja: sanitasi URL; cocokkan host ke daftar domain tiap platform (instagram, x/twitter, facebook, threads, tiktok);
 * untuk LinkedIn hanya jalur postingan yang dihitung (regex pada pathname).
 * Kalau diubah: halaman lowongan LinkedIn (`/jobs`) sengaja TIDAK dihitung sebagai postingan, tetapi tetap manual-only di
 * `classifyJobChannel`.
 */
/**
 * Tautan ke postingan atau profil media sosial (Instagram, X/Twitter, Facebook, Threads, TikTok, postingan LinkedIn).
 * Server tidak bisa membaca isinya karena platform-platform ini meminta login, dan tautan seperti ini bukan
 * tautan lamaran. Halaman lowongan LinkedIn (`/jobs`, `/company/.../jobs`) bukan termasuk, tetapi tetap manual-only.
 */
export function detectSocialPostPlatform(rawUrl: unknown): SocialPostPlatform | null {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return null  // tidak valid: null
  const u = new URL(safe)  // objek URL
  const host = u.hostname  // nama host
  if (hostMatchesDomain(host, ['instagram.com', 'instagr.am'])) return 'instagram'  // Instagram (termasuk domain pendek instagr.am)
  if (hostMatchesDomain(host, ['x.com', 'twitter.com'])) return 'x'  // X dan domain lama Twitter
  if (hostMatchesDomain(host, ['facebook.com', 'fb.com', 'fb.me', 'fb.watch'])) return 'facebook'  // Facebook dan domain pendeknya
  if (hostMatchesDomain(host, ['threads.net', 'threads.com'])) return 'threads'  // Threads
  if (hostMatchesDomain(host, ['tiktok.com'])) return 'tiktok'  // TikTok
  // Regex `/^\/(?:posts|feed\/update|pulse|embed\/feed)(?:\/|$)/i` pada pathname: `^\/` diawali garis miring; salah satu dari
  // "posts", "feed/update", "pulse", "embed/feed" (`\/` = garis miring literal, `(?:...)` kelompok tanpa tangkap, `|` atau);
  // lalu `(?:\/|$)` = garis miring lagi atau akhir string (jadi "/postsX" tidak cocok); flag `i` = tidak peka huruf besar-kecil.
  if (isLinkedInHost(host) && /^\/(?:posts|feed\/update|pulse|embed\/feed)(?:\/|$)/i.test(u.pathname)) return 'linkedin_post'
  return null  // bukan media sosial: null
}

/**
 * Apakah URL berupa postingan/profil media sosial (true bila `detectSocialPostPlatform` tidak null).
 */
export function isSocialPostUrl(rawUrl: unknown): boolean {
  return detectSocialPostPlatform(rawUrl) !== null  // true bila platform terdeteksi
}

/**
 * Apakah host URL termasuk domain ATS publik (PUBLIC_ATS_DOMAINS) atau subdomainnya. URL tidak valid = false.
 */
export function isPublicAtsUrl(rawUrl: unknown): boolean {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return false  // tidak valid: false
  return hostMatchesDomain(new URL(safe).hostname, PUBLIC_ATS_DOMAINS)  // cocokkan host dengan domain ATS publik
}

// Portal Uji: halaman lamaran tiruan milik Applify untuk uji coba. Dikenali dari host dan awalan path di dua konstanta berikut;
// diproses worker, bukan ekstensi.
/** Portal Uji Applify: halaman lamaran tiruan milik Applify untuk uji coba (worker, bukan ekstensi; selaras FE J5-06). */
const TEST_PORTAL_HOST = 'applify-smart-job-applications.vercel.app'
const TEST_PORTAL_PATH = '/uji-portal'  // awalan path Portal Uji

/**
 * Apakah URL milik Portal Uji Applify: host persis sama dengan TEST_PORTAL_HOST DAN path persis "/uji-portal" atau diawali
 * "/uji-portal/". Memakai `startsWith` dengan garis miring agar "/uji-portalx" tidak cocok.
 */
export function isTestPortalUrl(rawUrl: unknown): boolean {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return false  // tidak valid: false
  const u = new URL(safe)  // objek URL
  return u.hostname.toLowerCase() === TEST_PORTAL_HOST && (u.pathname === TEST_PORTAL_PATH || u.pathname.startsWith(`${TEST_PORTAL_PATH}/`))  // host persis sama, dan path persis atau diawali awalan Portal Uji
}

/**
 * Host tautan WhatsApp (`as const` = tuple read-only literal).
 */
const WHATSAPP_HOSTS = ['wa.me', 'api.whatsapp.com', 'chat.whatsapp.com'] as const

/**
 * Apakah URL tautan WhatsApp (wa.me, api.whatsapp.com, chat.whatsapp.com). Lamaran lewat WhatsApp hanya dikirim manual.
 */
export function isWhatsAppUrl(rawUrl: unknown): boolean {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return false  // tidak valid: false
  return hostMatchesDomain(new URL(safe).hostname, WHATSAPP_HOSTS)  // cocokkan host dengan daftar host WhatsApp
}

/**
 * Apakah URL formulir Google Forms publik.
 * Langkah: sanitasi; host huruf kecil tanpa "www."; true bila host "forms.gle" (shortlink); atau host "docs.google.com" dan path cocok
 * `/^\/(?:u\/\d+\/)?forms\//i`: diawali "/", lalu opsional "u/<angka>/" (akun Google ke-N, `\d+` = satu atau lebih digit),
 * lalu "forms/". Contoh: "/forms/d/e/..." dan "/u/1/forms/..." keduanya cocok.
 */
/** True untuk formulir Google Forms publik (termasuk /u/N/forms/ dan shortlink forms.gle). */
export function isGoogleFormUrl(rawUrl: unknown): boolean {
  const safe = sanitizeHttpUrl(rawUrl)  // URL bersih atau null
  if (!safe) return false  // tidak valid: false
  const u = new URL(safe)  // objek URL
  const host = u.hostname.toLowerCase().replace(/^www\./, '')  // host huruf kecil tanpa `www.`
  if (host === 'forms.gle') return true  // domain pendek Google Forms: sah
  return host === 'docs.google.com' && /^\/(?:u\/\d+\/)?forms\//i.test(u.pathname)  // docs.google.com dengan path `/forms/` (atau `/u/N/forms/`)
}

/**
 * Mengambil semua URL http(s) unik dari sebuah teks (misalnya deskripsi lowongan).
 * Parameter: `text`. Nilai kembali: array URL ternormalisasi, urutan kemunculan, tanpa duplikat.
 * Langkah kerja:
 * 1. Regex `/https?:\/\/[^\s<>"'\])}`]+/gi`: "http" + "s" opsional (`s?`) + "://" lalu SATU atau lebih karakter (`+`) yang BUKAN
 *    (`[^...]`) spasi (`\s`), `<`, `>`, tanda petik ganda/tunggal, `]`, `)`, `}`, atau backtick. Jadi URL berhenti pada penutup
 *    kurung atau tanda kutip. Flag `g` = semua kecocokan, `i` = tidak peka huruf besar-kecil.
 * 2. Buang tanda baca di ujung (`/[.,;:!?)]+$/`: salah satu karakter itu satu atau lebih di akhir).
 * 3. Sanitasi dan buang yang tidak valid atau sudah pernah ada (`Set` `seen`).
 */
export function extractUrlsFromText(text: string): string[] {
  if (!text) return []  // teks kosong: tidak ada URL
  // `text.match(regex)` dengan flag g mengembalikan array semua kecocokan atau null bila tidak ada; `?? []` menjaganya jadi array.
  const matches = text.match(/https?:\/\/[^\s<>"'\])}`]+/gi) ?? []
  const seen = new Set<string>()  // penanda URL yang sudah dilihat (anti duplikat)
  const urls: string[] = []  // hasil URL unik
  for (const m of matches) {  // tiap kecocokan
    const cleaned = m.replace(/[.,;:!?)]+$/, '')  // buang tanda baca di ujung URL
    const safe = sanitizeHttpUrl(cleaned)  // bersihkan dan validasi
    if (!safe || seen.has(safe)) continue  // tidak valid atau sudah ada: lewati
    seen.add(safe)  // catat sudah dilihat
    urls.push(safe)  // simpan URL
  }
  return urls  // kembalikan daftar
}

/**
 * Mengambil URL ATS publik pertama dari teks deskripsi (atau null). Dipakai `classifyJobChannel` untuk meningkatkan kanal bila
 * deskripsi memuat tautan langsung ke Greenhouse, Lever, dan sebagainya.
 */
export function extractPublicAtsUrl(description: string): string | null {
  for (const url of extractUrlsFromText(description)) {  // periksa tiap URL dari deskripsi
    if (isPublicAtsUrl(url)) return url  // URL ATS publik pertama: kembalikan
  }
  return null  // tidak ada: null
}

/**
 * Mengambil email rekruter pertama yang layak dari teks.
 * Parameter: `description`. Nilai kembali: email (huruf asli), atau null.
 * Langkah kerja:
 * 1. Regex `/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}/g`: bagian lokal (huruf, angka, titik, garis bawah, %, +, -), "@",
 *    domain (huruf, angka, titik, tanda hubung), titik literal (`\.`), lalu akhiran huruf 2 sampai 63 karakter (`{2,63}`).
 *    Tanda `-` di ujung kelas karakter berarti tanda hubung literal.
 * 2. Buang tanda baca di ujung kandidat.
 * 3. Lewati bila tidak lolos `isValidApplyEmail` (aturan ketat), bagian lokalnya ada di IGNORED_EMAIL_LOCAL, atau domainnya
 *    (atau induknya) ada di IGNORED_EMAIL_DOMAINS.
 * 4. Kembalikan kandidat pertama yang lolos.
 * Kalau diubah: bila daftar abaikan dikosongkan, alamat noreply atau contoh "user@example.com" bisa menjadi email rekruter dan
 * lowongan salah diarahkan ke `email_direct`.
 */
export function extractApplyEmail(description: string): string | null {
  if (!description) return null  // teks kosong: null
  const matches = description.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}/g) ?? []  // cari kandidat email dengan regex
  for (const raw of matches) {  // periksa tiap kandidat
    const candidate = raw.trim().replace(/[.,;:!?)]+$/, '')  // buang tanda baca di ujung
    if (!isValidApplyEmail(candidate)) continue  // format email tidak valid: lewati
    // Destructuring array hasil `split('@')`: bagian sebelum dan sesudah "@" (setelah huruf kecil agar pembandingan konsisten).
    const [local, domain] = candidate.toLowerCase().split('@')
    if (IGNORED_EMAIL_LOCAL.has(local)) continue  // bagian lokal terlarang (noreply dan sejenisnya): lewati
    if (IGNORED_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) continue  // domain terlarang (contoh, pelacak): lewati
    return candidate  // email layak pertama: kembalikan
  }
  return null  // tidak ada: null
}

/**
 * Inti file: menentukan kanal lamaran satu lowongan. Murni (tidak membaca DB atau jaringan).
 *
 * Parameter: `job` = JobChannelInput (baris `jobs` sebagian). Nilai kembali: ChannelClassification.
 * Langkah kerja (pengecekan berurutan, yang pertama cocok langsung dikembalikan):
 * 1. Hitung bahan: label `platform`, `primaryUrl` (pertama yang valid dari external_url, url, apply_url), URL ATS dari beberapa
 *    sumber, dan email rekruter.
 * 2. LinkedIn (URL LinkedIn, atau label linkedin tanpa URL): `auth_portal`, manual-only, worker dan ekstensi mati.
 * 3. Portal Uji Applify: `external_web`, worker.
 * 4. ATS publik (ada URL ATS, atau label ATS publik dengan URL yang BUKAN di portal login):
 *    a. ATS rawan CAPTCHA dengan host yang bisa dibuka ekstensi: worker mati, ekstensi duluan (`extensionFirst`).
 *    b. Selain itu: worker boleh (`autoWorkerSupported` true bila ada URL), ekstensi bila host didukung.
 * 5. Ada email rekruter: `email_direct`.
 * 6. Portal login (host di AUTH_PORTAL_DOMAINS atau label di AUTH_PORTAL_PLATFORMS): `auth_portal`; ekstensi bila host didukung;
 *    eksperimental bila ATS korporasi kompleks.
 * 7. Tautan WhatsApp: `external_web`, manual-only.
 * 8. Google Form: `external_web`, worker lebih dulu dan ekstensi cadangan.
 * 9. Sisanya: `external_web` (ekstensi bila host didukung; tanpa URL pun dikembalikan dengan alasan "belum memiliki tautan").
 * Efek samping: tidak ada.
 * Kalau diubah: mengubah urutan mengubah jalur lamaran; mis. memindahkan cek email ke atas membuat lowongan ATS yang menyebut email
 * terkirim lewat Gmail, bukan formulir. Mengubah `reason` hanya mengubah teks penjelasan di UI.
 */
export function classifyJobChannel(job: JobChannelInput): ChannelClassification {
  // Label platform: `job.platform ?? job.platform_source ?? ''` (dua nama kolom, pakai yang ada), diubah ke string, di-trim, huruf kecil.
  // `??` = pakai sisi kanan hanya bila sisi kiri null/undefined.
  const platform = String(job.platform ?? job.platform_source ?? '')
    .trim()  // buang spasi di pinggir
    .toLowerCase()  // huruf kecil
  const description = String(job.description ?? '')  // teks deskripsi, kosong bila tidak ada
  // `primaryUrl`: URL lamaran utama. `a ?? b ?? c` mengambil yang pertama yang tidak null, dan tiap kandidat sudah lewat `sanitizeHttpUrl`
  // (jadi null bila tidak valid).
  const primaryUrl =
    sanitizeHttpUrl(job.external_url) ?? sanitizeHttpUrl(job.url) ?? sanitizeHttpUrl(job.apply_url)  // ambil URL pertama yang valid dari tiga kolom
  // `storedResolvedAts`: URL ATS yang pernah tersimpan di `resolved_apply_url`, hanya dipakai bila benar-benar URL ATS publik.
  const storedResolvedAts = isPublicAtsUrl(job.resolved_apply_url) ? sanitizeHttpUrl(job.resolved_apply_url) : null
  // `descAtsUrl`: URL ATS publik yang ditemukan di dalam teks deskripsi (atau null).
  const descAtsUrl = extractPublicAtsUrl(description)
  // Urutan prioritas URL ATS: jika URL utama sendiri ATS publik pakai itu; kalau tidak, pakai yang tersimpan, lalu yang ada di deskripsi.
  // Perhatikan prioritas operator: `??` lebih kuat daripada `? :`, jadi dibaca `isPublicAtsUrl(primaryUrl) ? primaryUrl : (storedResolvedAts ?? descAtsUrl)`.
  const resolvedAtsUrl = isPublicAtsUrl(primaryUrl) ? primaryUrl : storedResolvedAts ?? descAtsUrl
  // Email rekruter: pakai kolom `apply_email` bila valid, kalau tidak cari di deskripsi. `isValidApplyEmail` bertipe type guard sehingga
  // TypeScript tahu hasilnya string pada cabang benar.
  const applyEmail = isValidApplyEmail(job.apply_email) ? job.apply_email : extractApplyEmail(description)

  // Cabang 1: LinkedIn. `isLinkedInUrl(primaryUrl) || (platform === 'linkedin' && !primaryUrl)`: URL-nya LinkedIn, atau labelnya linkedin
  // dan tidak ada URL sama sekali. Semua bendera otomatis mati dan `manualOnly: true`.
  // Kebijakan LinkedIn manual-only: baik worker headless maupun ekstensi menolak auto-apply di LinkedIn.
  if (isLinkedInUrl(primaryUrl) || (platform === 'linkedin' && !primaryUrl)) {
    return {  // keputusan: LinkedIn hanya manual
      channel: 'auth_portal',  // kanal portal login
      platform: platform || 'linkedin',  // label platform, bawaan linkedin
      applyUrl: primaryUrl,  // URL lamaran utama
      resolvedApplyUrl: resolvedAtsUrl,  // URL ATS yang ditemukan
      applyEmail,  // email rekruter
      autoWorkerSupported: false,  // worker mati
      emailApplySupported: false,  // email mati
      extensionSupported: false,  // ekstensi mati
      manualOnly: true,  // hanya manual
      reason: 'Lowongan LinkedIn hanya dilamar manual demi keamanan akun (worker dan ekstensi tidak dijalankan di domain LinkedIn).',  // alasan untuk pengguna
    }
  }

  // Cabang 2: Portal Uji Applify (halaman uji milik Applify). Dikerjakan worker, ekstensi mati.
  // Portal Uji Applify diproses agen (worker), bukan ekstensi (selaras frontend J5-06).
  if (isTestPortalUrl(primaryUrl)) {
    return {  // keputusan: Portal Uji, dikerjakan worker
      channel: 'external_web',  // kanal situs luar
      platform: platform || 'portal-uji',  // label platform
      applyUrl: primaryUrl,  // URL lamaran
      resolvedApplyUrl: null,  // tanpa URL ATS
      applyEmail: null,  // tanpa email
      autoWorkerSupported: true,  // worker aktif
      emailApplySupported: false,  // email mati
      extensionSupported: false,  // ekstensi mati
      manualOnly: false,  // bukan manual
      reason: 'Formulir uji milik Applify. Agen server yang mengisinya tanpa Ekstensi Browser.',  // alasan: formulir uji milik Applify diisi agen server
    }
  }

  // `primaryOnLoginPortal`: true bila URL utama berada di portal login (JobStreet, Glints, ...). Dipakai agar label platform ATS yang
  // salah pada data campur aduk tidak mengirim lowongan portal login ke worker. `Boolean(primaryUrl) && ...` mencegah `new URL(null)`;
  // `primaryUrl as string` = penegasan tipe (sudah dijamin tidak null oleh cek di kirinya).
  // Label platform ATS pada URL portal login (data campur aduk) tidak boleh mengirim lowongan itu ke worker.
  const primaryOnLoginPortal = Boolean(primaryUrl) && isLoginPortalHost(new URL(primaryUrl as string).hostname)

  // Cabang 3: ATS publik. Syarat: ada URL ATS yang ditemukan, ATAU label platform termasuk PUBLIC_ATS_PLATFORMS dengan URL utama yang
  // ada dan bukan portal login.
  if (resolvedAtsUrl || (platform && PUBLIC_ATS_PLATFORMS.has(platform) && primaryUrl && !primaryOnLoginPortal)) {
    // `targetUrl` = URL ATS bila ada, kalau tidak URL utama. `extensionSupported` = host target bisa dibuka ekstensi.
    const targetUrl = resolvedAtsUrl ?? primaryUrl
    const extensionSupported = isExtensionUrl(targetUrl)  // host target bisa dibuka ekstensi
    // `extensionFirst`: true bila ekstensi mendukung host itu DAN host itu ada di daftar ATS rawan CAPTCHA (Ashby/Lever/SmartRecruiters).
    // STATUS REQ-061: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-first-ats.test.ts) | E2E BELUM
    // Ashby, Lever, dan SmartRecruiters: ekstensi lebih dulu (lihat EXTENSION_FIRST_ATS). Syaratnya host-nya memang bisa dibuka ekstensi.
    const extensionFirst = extensionSupported && isExtensionFirstUrl(targetUrl)
    // Cabang 3a: ekstensi lebih dulu. `autoWorkerSupported: false` supaya `routesToExtension` memilih ekstensi; `extensionFirst: true`.
    // Label platform: label asli, atau nama dari `extensionFirstPlatform`, atau 'ats'.
    if (extensionFirst) {
      return {  // keputusan: ATS publik, ekstensi lebih dulu
        channel: 'public_ats',  // kanal ATS publik
        platform: platform || extensionFirstPlatform(targetUrl) || 'ats',  // label platform: asli, atau dari host rawan CAPTCHA, atau ats
        applyUrl: targetUrl,  // URL target
        resolvedApplyUrl: resolvedAtsUrl,  // URL ATS yang ditemukan
        applyEmail,  // email rekruter (bila ada)
        autoWorkerSupported: false,  // worker mati agar `routesToExtension` memilih ekstensi
        emailApplySupported: Boolean(applyEmail),  // email didukung bila ada alamat
        extensionSupported: true,  // ekstensi didukung
        manualOnly: false,  // bukan manual
        extensionFirst: true,  // penanda ekstensi lebih dulu
        reason:  // alasan untuk pengguna
          'Formulir ATS publik yang sering menampilkan CAPTCHA ke agen server, jadi langsung dikerjakan Ekstensi Browser Applify di browser kamu. Bila CAPTCHA masih muncul, kamu menyelesaikannya sendiri lalu menekan Kirim Sekarang di panel ekstensi.',
      }
    }
    // Cabang 3b: ATS publik biasa. Worker boleh jika ada URL target; ekstensi bila host didukung. Alasan membedakan apakah tautan ATS
    // ditemukan di deskripsi (URL utama berbeda dari URL ATS) atau memang URL utamanya.
    return {
      channel: 'public_ats',  // keputusan: ATS publik biasa
      platform: platform || 'ats',  // label platform atau ats
      applyUrl: targetUrl,  // URL target
      resolvedApplyUrl: resolvedAtsUrl,  // URL ATS yang ditemukan
      applyEmail,  // email rekruter (bila ada)
      autoWorkerSupported: Boolean(targetUrl),  // worker boleh bila ada URL target
      emailApplySupported: Boolean(applyEmail),  // email didukung bila ada alamat
      extensionSupported,  // ekstensi sesuai host target
      manualOnly: false,  // bukan manual
      reason:  // alasan: berbeda bila tautan ATS ditemukan di deskripsi
        resolvedAtsUrl && primaryUrl && resolvedAtsUrl !== primaryUrl
          ? 'Tautan ATS publik ditemukan di deskripsi; pengisian otomatis agen dan ekstensi tersedia.'
          : 'Formulir ATS publik; pengisian otomatis agen dan ekstensi Chrome/Edge tersedia.',
    }
  }

  // Cabang 4: email rekruter. Worker mati, email didukung, ekstensi mengikuti host URL utama. Cabang ini berada SEBELUM cek portal login.
  if (applyEmail) {
    return {  // keputusan: email langsung
      channel: 'email_direct',  // kanal email
      platform: platform || 'email',  // label platform atau email
      applyUrl: primaryUrl,  // URL utama (bila ada)
      resolvedApplyUrl: null,  // tanpa URL ATS
      applyEmail,  // email rekruter
      autoWorkerSupported: false,  // worker mati
      emailApplySupported: true,  // email didukung
      extensionSupported: isExtensionUrl(primaryUrl),  // ekstensi mengikuti host URL utama
      manualOnly: false,  // bukan manual
      reason: `Alamat email rekruter (${applyEmail}) terdeteksi; dapat dikirim via Gmail Applify setelah persetujuan.`,  // alasan menyebut alamat email yang terdeteksi
    }
  }

  // `primaryHost` = hostname URL utama (string kosong bila tidak ada URL). Dipakai cabang portal dan cabang terakhir.
  const primaryHost = primaryUrl ? new URL(primaryUrl).hostname : ''
  // `isPortal`: host cocok AUTH_PORTAL_DOMAINS, ATAU label platform ada di AUTH_PORTAL_PLATFORMS. Tanda `? :` memberi false bila label kosong.
  const isPortal =
    (primaryHost && hostMatchesDomain(primaryHost, AUTH_PORTAL_DOMAINS)) ||  // host URL utama cocok dengan domain portal login
    (platform ? AUTH_PORTAL_PLATFORMS.has(platform) : false)  // atau label platform termasuk portal login

  // Cabang 6: portal login. `viaExtension` = host bisa dibuka ekstensi; `experimentalExtension` = lewat ekstensi DAN ATS korporasi kompleks.
  if (isPortal) {
    const viaExtension = isExtensionUrl(primaryUrl)  // host URL utama bisa dibuka ekstensi
    const experimentalExtension = viaExtension && isCorporateComplexAtsHost(primaryHost)  // eksperimental: lewat ekstensi dan ATS korporasi kompleks
    return {  // keputusan: portal login
      channel: 'auth_portal',  // kanal portal login
      platform: platform || primaryHost || 'portal',  // label platform, host, atau portal
      applyUrl: primaryUrl,  // URL utama
      resolvedApplyUrl: null,  // tanpa URL ATS
      applyEmail: null,  // tanpa email
      autoWorkerSupported: false,  // worker mati
      emailApplySupported: false,  // email mati
      extensionSupported: viaExtension,  // ekstensi sesuai host
      manualOnly: false,  // bukan manual
      // Spread bersyarat: properti `experimentalExtension: true` ditambahkan hanya bila eksperimental; kalau tidak, `{}` (tidak ada properti).
      ...(experimentalExtension ? { experimentalExtension: true } : {}),
      reason: experimentalExtension  // alasan bertingkat: eksperimental, lewat ekstensi, atau belum didukung
        ? 'Portal ATS korporasi kompleks ini bersifat eksperimental untuk Ekstensi Browser; melamar manual di situs perusahaan disarankan bila formulir multi-langkah gagal.'  // cabang eksperimental
        : viaExtension  // bukan eksperimental: bisa lewat ekstensi?
          ? 'Portal membutuhkan sesi masuk akun pelamar; gunakan Ekstensi Browser Applify langsung di tab Chrome/Edge milikmu.'  // ya: pakai Ekstensi Browser
          : 'Portal membutuhkan sesi masuk akun pelamar dan belum didukung Ekstensi Browser Applify; lamar manual di situsnya.',  // tidak: lamar manual
    }
  }

  // Cabang 7: WhatsApp, manual saja (tidak dijalankan agen maupun ekstensi).
  if (isWhatsAppUrl(primaryUrl)) {
    return {  // keputusan: WhatsApp, manual saja
      channel: 'external_web',  // kanal situs luar
      platform: 'whatsapp',  // label platform
      applyUrl: primaryUrl,  // URL utama
      resolvedApplyUrl: null,  // tanpa URL ATS
      applyEmail: null,  // tanpa email
      autoWorkerSupported: false,  // worker mati
      emailApplySupported: false,  // email mati
      extensionSupported: false,  // ekstensi mati
      manualOnly: true,  // hanya manual
      reason: 'Lamaran lewat tautan WhatsApp hanya dikirim manual langsung oleh pelamar (tidak dijalankan oleh agen maupun ekstensi).',  // alasan untuk pengguna
    }
  }

  // Cabang 8: Google Form publik. Worker lebih dulu; bila formulir butuh login Google, unggah berkas, CAPTCHA, atau pertanyaan wajib
  // tambahan, penanganan beralih ke ekstensi.
  // Google Forms dijalankan worker terlebih dahulu (formulir publik) dan mendukung handoff ke Ekstensi Browser
  // bila formulir meminta login Google, unggah berkas, CAPTCHA, atau ada pertanyaan wajib tanpa jawaban.
  if (isGoogleFormUrl(primaryUrl)) {
    return {  // keputusan: Google Form
      channel: 'external_web',  // kanal situs luar
      platform: 'google_forms',  // label platform
      applyUrl: primaryUrl,  // URL formulir
      resolvedApplyUrl: null,  // tanpa URL ATS
      applyEmail: null,  // tanpa email
      autoWorkerSupported: true,  // worker lebih dulu
      emailApplySupported: false,  // email mati
      extensionSupported: true,  // ekstensi sebagai cadangan
      manualOnly: false,  // bukan manual
      reason:  // alasan untuk pengguna
        'Formulir Google Form publik. Agen server mengisinya terlebih dahulu setelah disetujui, dan beralih ke Ekstensi Browser bila formulir meminta login Google, unggah berkas, CAPTCHA, atau pertanyaan wajib tambahan.',
    }
  }

  // Cabang 9 (terakhir): sisanya `external_web`. Bila host didukung ekstensi, ekstensi dipakai; ATS korporasi kompleks diberi tanda
  // eksperimental. `reason` memakai ternary bersarang: tanpa URL, eksperimental, lewat ekstensi, atau belum didukung.
  const externalViaExtension = isExtensionUrl(primaryUrl)
  const externalExperimental = externalViaExtension && isCorporateComplexAtsHost(primaryHost)  // eksperimental: lewat ekstensi dan ATS korporasi kompleks
  return {  // keputusan terakhir: situs luar
    channel: 'external_web',  // kanal situs luar
    platform: platform || primaryHost || 'web',  // label platform, host, atau web
    applyUrl: primaryUrl,  // URL utama
    resolvedApplyUrl: null,  // tanpa URL ATS
    applyEmail: null,  // tanpa email
    autoWorkerSupported: false,  // worker mati
    emailApplySupported: false,  // email mati
    extensionSupported: externalViaExtension,  // ekstensi sesuai host
    manualOnly: false,  // bukan manual
    ...(externalExperimental ? { experimentalExtension: true } : {}),  // tanda eksperimental hanya bila berlaku
    reason: !primaryUrl  // alasan bertingkat: tanpa URL
      ? 'Lowongan belum memiliki tautan lamaran eksternal.'  // tanpa URL: lowongan belum punya tautan lamaran
      : externalExperimental  // eksperimental?
        ? 'ATS korporasi eksternal ini bersifat eksperimental untuk Ekstensi Browser; melamar manual di situs perusahaan disarankan bila formulir multi-langkah gagal.'  // ya: peringatan eksperimental
        : externalViaExtension  // bukan eksperimental: bisa lewat ekstensi?
          ? 'Situs karier eksternal; gunakan Ekstensi Browser Applify agar tahan terhadap login/CAPTCHA, atau lamar manual.'  // ya: pakai Ekstensi Browser
          : 'Situs karier eksternal yang belum didukung Ekstensi Browser Applify; lamar manual di situsnya.',  // tidak: lamar manual
  }
}

/**
 * Apakah lowongan ini harus dikerjakan Ekstensi Browser (antrean `extension_apply`).
 * Parameter: `c` = ChannelClassification (boleh null/undefined). Nilai kembali: boolean.
 * Syarat (semua harus benar): klasifikasi ada, kanal bukan `email_direct`, bukan `manualOnly`, worker TIDAK mendukung
 * (`!autoWorkerSupported`), dan ekstensi mendukung. `Boolean(...)` memastikan hasil boolean walau `c` null.
 * Kalau diubah: bila syarat `!c.autoWorkerSupported` dibuang, ATS publik yang diisi worker ikut dialihkan ke ekstensi.
 */
/**
 * Lowongan ini harus dikerjakan Ekstensi Browser (antrean `extension_apply`): bukan LinkedIn (`manualOnly`),
 * bukan email langsung (`email_direct`), bukan ATS publik yang diisi worker, dan hostnya ada di daftar yang
 * bisa dibuka ekstensi. ATS publik rawan CAPTCHA (`extensionFirst`, REQ-061) ikut masuk karena
 * `autoWorkerSupported` mereka false.
 */
export function routesToExtension(c: ChannelClassification | null | undefined): boolean {
  return Boolean(c && c.channel !== 'email_direct' && !c.manualOnly && !c.autoWorkerSupported && c.extensionSupported)  // ekstensi bila bukan email, bukan manual, worker mati, dan host didukung ekstensi
}

/**
 * Target eksekusi saat persetujuan disetujui: 'worker' (antrean `apply`), 'extension' (antrean `extension_apply`), 'email_direct'
 * (lewat panel Email Apply), atau 'manual' (hanya dicatat).
 */
export type ApprovalDispatchTarget = 'worker' | 'extension' | 'email_direct' | 'manual'

/**
 * Menurunkan target eksekusi dari klasifikasi.
 * Parameter: `c` (boleh null). Nilai kembali: ApprovalDispatchTarget.
 * Langkah kerja (berurutan): tanpa klasifikasi -> 'worker' (cadangan, perilaku lama); `manualOnly` -> 'manual'; kanal
 * `email_direct` -> 'email_direct'; `routesToExtension(c)` -> 'extension'; selain itu 'worker'.
 * Kalau diubah: urutan penting; memindahkan cek `routesToExtension` ke atas bisa membuat lowongan manual-only masuk antrean ekstensi.
 */
/**
 * Menentukan target eksekusi saat pengguna menekan Setujui (`POST /api/approvals/:id/approve`):
 *   - `manual`       : LinkedIn / `manualOnly` — persetujuan dicatat tetapi TIDAK mengantrekan worker/ekstensi.
 *   - `email_direct` : lamaran lewat email rekruter — persetujuan dicatat, pengiriman lewat panel Email Apply.
 *   - `extension`    : portal login / ATS yang dirutekan ke ekstensi browser (`extension_apply`).
 *   - `worker`       : ATS publik (atau cadangan bila metadata lowongan tidak terbaca) -> antrean `apply`.
 */
export function approvalDispatchTarget(c: ChannelClassification | null | undefined): ApprovalDispatchTarget {
  if (!c) return 'worker'  // tanpa klasifikasi: worker (perilaku lama)
  if (c.manualOnly) return 'manual'  // hanya manual: manual
  if (c.channel === 'email_direct') return 'email_direct'  // kanal email: email langsung
  if (routesToExtension(c)) return 'extension'  // ke ekstensi bila `routesToExtension` benar
  return 'worker'  // sisanya: worker
}

/**
 * Apakah isi kolom jsonb `application_logs.details` menandakan kiriman tertahan CAPTCHA/anti-bot.
 * Parameter: `details` (unknown). Nilai kembali: true bila `details.reason === 'captcha_blocked'` atau
 * `details.submit_check.verdict === 'captcha_blocked'`. Bukan objek -> false. `?.` = akses aman bila `submit_check` null/undefined.
 */
/** True bila satu baris `application_logs.details` mencatat kiriman yang tertahan CAPTCHA atau tantangan anti-bot. */
export function logShowsCaptcha(details: unknown): boolean {
  if (!details || typeof details !== 'object') return false  // bukan objek: false
  // Penegasan tipe: memberi tahu TypeScript bentuk yang diharapkan dari `details` (kedua properti opsional dan bertipe unknown).
  const d = details as { reason?: unknown; submit_check?: { verdict?: unknown } | null }
  return d.reason === 'captcha_blocked' || d.submit_check?.verdict === 'captcha_blocked'  // CAPTCHA bila `reason` atau `verdict` pada `submit_check` bernilai captcha_blocked
}

/**
 * Apakah percobaan agen sebelumnya untuk lowongan ini tertahan CAPTCHA.
 * Parameter: `db` (objek dengan `from(table)`), `userId`, `jobId`. Nilai kembali: Promise<boolean>.
 * Padanan SQL: SELECT details FROM application_logs WHERE user_id = :userId AND job_id = :jobId ORDER BY created_at DESC LIMIT 20.
 * Lalu true bila salah satu dari 20 baris terbaru memenuhi `logShowsCaptcha`.
 * Kasus tepi: galat query atau hasil bukan array = false (tetap ke worker). `try/catch` juga menelan galat tak terduga.
 * Efek samping: hanya membaca DB.
 * Kalau diubah: memperbesar `limit` mencari CAPTCHA lebih jauh ke belakang; menurunkannya ke 1 hanya melihat percobaan terakhir.
 */
/**
 * Apakah percobaan agen sebelumnya untuk lowongan ini tertahan CAPTCHA (misalnya Turnstile Workable, OTO-03, 30 November
 * 2026). Browser headless worker tidak bisa melewati tantangan itu, jadi persetujuan ulang untuk lowongan yang sama
 * dialihkan ke Ekstensi Browser: ekstensi mengisi di browser pengguna, dan pengguna sendiri yang menyelesaikan CAPTCHA
 * lalu menekan Kirim Sekarang. Galat baca = false (tetap ke worker, perilaku lama).
 */
export async function priorCaptchaBlock(db: { from(table: string): any }, userId: string, jobId: string): Promise<boolean> {
  try {  // galat database tidak boleh menggagalkan persetujuan
    // Padanan SQL: `SELECT details FROM application_logs WHERE user_id = ? AND job_id = ? ORDER BY created_at DESC LIMIT
    // 20`.
    const { data, error } = await db
      .from('application_logs')  // tabel log aplikasi
      .select('details')  // hanya kolom `details`
      .eq('user_id', userId)  // milik pengguna ini
      .eq('job_id', jobId)  // untuk lowongan ini
      .order('created_at', { ascending: false })  // terbaru dulu
      .limit(20)  // 20 catatan terakhir
    if (error || !Array.isArray(data)) return false  // galat atau bukan larik: anggap tidak tertahan
    return data.some((row: { details?: unknown }) => logShowsCaptcha(row?.details))  // ada satu catatan yang menunjukkan CAPTCHA
  } catch {  // galat lain (jaringan, dan seterusnya)
    return false  // anggap tidak tertahan
  }
}

/**
 * Membaca lowongan dari DB lalu mengklasifikasikannya.
 *
 * Parameter: `db` (objek `{ from }`), `jobId`, `opts.userId` (opsional; bila diberikan, lowongan privat milik orang lain disembunyikan).
 * Nilai kembali: Promise<ChannelClassification | null> (null = lowongan tidak ada atau tidak boleh diakses).
 * Langkah kerja:
 * 1. Ambil baris `jobs` lewat `selectJobWithVisibility` dengan kolom id, platform_source, title, company, external_url, description.
 *    Padanan SQL: SELECT id, platform_source, title, company, external_url, description, visibility, created_by FROM jobs WHERE id = :jobId LIMIT 1.
 * 2. Galat kode '22P02' (Postgres: teks bukan UUID yang sah) menjadi null (diperlakukan "tidak ditemukan"); galat lain dilempar.
 * 3. Tidak ada baris -> null. Bila `userId` diberikan dan lowongan tidak boleh diakses pengguna itu -> null.
 * 4. Panggil `classifyJobChannel`.
 * Efek samping: membaca DB.
 * Kalau diubah: bila cek `isJobAccessibleToUser` dibuang, pengguna bisa melihat klasifikasi lowongan privat orang lain.
 */
export async function resolveApplyChannel(
  db: { from(table: string): any },  // klien database
  jobId: string,  // id lowongan
  opts?: { userId?: string }  // opsi: id pengguna untuk pemeriksaan privasi
): Promise<ChannelClassification | null> {  // hasil: klasifikasi, atau null bila lowongan tidak ditemukan
  // Destructuring hasil query: ambil `data` sebagai `job` (ganti nama) dan `error`. Supabase tidak melempar galat query; ia mengisinya di `error`.
  // Padanan SQL: `SELECT id, platform_source, title, company, external_url, description, visibility, created_by FROM
  // jobs WHERE id = ? LIMIT 1`.
  const { data: job, error } = await selectJobWithVisibility(
    db,
    jobId,
    'id, platform_source, title, company, external_url, description'
  )

  if (error) {  // query mengembalikan galat
    // Kode '22P02' = invalid_text_representation (mis. id bukan UUID). Dibalas "tidak ditemukan" agar rute memberi 404, bukan 500.
    if (error.code === '22P02') return null
    throw new Error(`channel lookup failed: ${error.message}`)  // galat lain dilempar agar rute menjawab 500
  }
  if (!job) return null  // tidak ada baris: null
  // `opts?.userId !== undefined`: cek privasi hanya bila pemanggil menyebut userId. Pemanggil tanpa userId (mis. kode internal) tidak
  // disaring.
  if (opts?.userId !== undefined && !isJobAccessibleToUser(job, opts.userId)) {
    return null  // lowongan privat milik orang lain: dianggap tidak ada
  }
  return classifyJobChannel(job)  // lowongan terbaca: klasifikasikan
}

/**
 * Menerjemahkan target eksekusi ke nilai kolom `approval_requests.apply_channel`.
 * Parameter: `target`. Nilai kembali: 'worker' | 'extension' untuk dua target yang diantre, null untuk 'email_direct' dan 'manual'
 * (tidak diantre, jadi kolom tidak ditulis dan memakai nilai bawaan database). Kolom ini bertanda NOT NULL dengan bawaan 'worker'
 * dan CHECK hanya 'worker' atau 'extension' (lihat komentar lama di bawah).
 */
// STATUS BL-018: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * Kolom `approval_requests.apply_channel` (NOT NULL, bawaan 'worker', CHECK 'worker' atau 'extension') untuk satu target
 * eksekusi. `email_direct` dan `manual` tidak diantre, jadi kolomnya tidak ditulis (null).
 */
export function approvalChannelColumn(target: ApprovalDispatchTarget): 'worker' | 'extension' | null {
  return target === 'worker' || target === 'extension' ? target : null  // hanya 'worker' dan 'extension' disimpan; sisanya null
}

/**
 * Satu-satunya keputusan target eksekusi untuk satu lowongan, dipakai saat persetujuan DIBUAT dan saat DISETUJUI agar keduanya selalu sama.
 * Parameter: `db`, `userId`, `jobId`. Nilai kembali: Promise<ApprovalDispatchTarget>; tidak pernah melempar.
 * Langkah kerja:
 * 1. `resolveApplyChannel` (dengan userId, jadi lowongan privat orang lain tidak terbaca).
 * 2. `approvalDispatchTarget` menurunkan target.
 * 3. Bila target 'worker', ekstensi didukung, dan sebelumnya pernah tertahan CAPTCHA (`priorCaptchaBlock`): ubah ke 'extension'.
 * 4. Galat apa pun = 'worker'.
 * Efek samping: membaca DB (jobs dan application_logs); tidak menulis.
 * Kalau diubah: tanpa langkah 3, persetujuan ulang untuk lowongan yang tertahan CAPTCHA terus dicoba worker dan gagal lagi.
 */
/**
 * Satu-satunya keputusan target eksekusi untuk satu lowongan: dipakai saat persetujuan DIBUAT (supaya baris `pending`
 * tidak membawa nilai bawaan 'worker' padahal lowongannya portal login) dan saat DISETUJUI (yang mengantrekan pekerjaan).
 * Urutannya: klasifikasi kanal lowongan, lalu CAPTCHA sebelumnya mengalihkan worker ke ekstensi. Galat apa pun = 'worker'.
 */
export async function decideApprovalDispatch(
  db: { from(table: string): any },  // klien database
  userId: string,  // id pengguna
  jobId: string  // id lowongan
): Promise<ApprovalDispatchTarget> {  // hasil: target eksekusi
  try {  // galat apa pun jatuh ke worker
    const classified = await resolveApplyChannel(db, jobId, { userId })  // klasifikasi lowongan (dengan pemeriksaan privasi pengguna)
    let target = approvalDispatchTarget(classified)  // target awal dari klasifikasi
    // Cek CAPTCHA hanya dijalankan bila target sementara 'worker' dan ekstensi memang mendukung host itu (hemat query: `&&` berhenti
    // pada kondisi pertama yang salah). `classified?.extensionSupported` aman bila `classified` null.
    // Worker pernah tertahan CAPTCHA di lowongan ini: ulangi lewat ekstensi, tempat pengguna bisa menyelesaikannya.
    if (target === 'worker' && classified?.extensionSupported && (await priorCaptchaBlock(db, userId, jobId))) {
      target = 'extension'  // alihkan ke ekstensi
    }
    return target  // kembalikan target akhir
  // Galat apa pun (DB, jaringan) dijawab 'worker' agar pembuatan atau persetujuan lamaran tidak gagal.
  } catch {
    return 'worker'  // galat apa pun: worker
  }
}
