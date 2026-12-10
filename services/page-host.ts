/*
 * =====================================================================================================
 * services/page-host.ts  |  MENGIKAT HALAMAN YANG DIBUKA EKSTENSI KE LOWONGAN PERSETUJUAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Ekstensi Chrome mengirim URL tab aktif saat pengguna ingin mengirim lamaran. Tanpa pemeriksaan, satu persetujuan untuk
 *   lowongan A bisa dipakai menekan Submit di tab sembarang (celah keamanan). File ini memutuskan apakah URL halaman itu
 *   "milik" lowongan yang disetujui, berdasarkan perbandingan host (nama domain). Sifatnya fail closed: ragu berarti ditolak.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/extension-runner.ts (authorizeExtensionSubmit, rute POST /api/extension/authorize-submit di
 *   api/routes/extension.ts) lewat pageMatchesJob() dan isPortalHomeInsteadOfJob(), dan oleh services/extension-planner.ts
 *   (rute POST /api/extension/plan-form) untuk blocker `off_job_page`. File ini memanggil services/apply-channel.ts
 *   (classifyJobChannel, sanitizeHttpUrl, hostMatchesDomain) dan daftar domain dari services/domain-manifest.generated.ts.
 *   Daftar domain itu diturunkan dari satu berkas bersama (shared/domains.json); tes extension/tests/bridge.test.ts memeriksa
 *   file ini tetap mengimpor dari manifest tersebut. Tes lain: tests/page-host.test.ts, tests/extension-handoff-uat045.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip middleware / Policy "pastikan permintaan datang dari origin yang benar" (seperti pengecekan Referer/Origin pada
 *   form), tetapi untuk tab browser pengguna.
 *
 * DAFTAR ISI
 *   KNOWN_ATS_DOMAINS (ekspor ulang)   daftar domain ATS yang dikenal
 *   TENANT_SUBDOMAIN_ATS_DOMAINS       ATS yang memberi tiap perusahaan subdomain sendiri
 *   SECOND_LEVEL_LABELS, SHARED_HOSTING_SUFFIXES   bahan menebak "domain terdaftar" tanpa daftar sufiks publik penuh
 *   normalizeHost()            merapikan hostname
 *   registrableDomain()        perkiraan domain terdaftar (acme.co.id, acme.com, ...)
 *   isKnownAtsHostname()       apakah host termasuk ATS yang dikenal
 *   tenantAtsDomain(), portalFamily()   pembantu aturan 2 dan 4
 *   PageJobMatch               tipe hasil: { ok, rule }
 *   jobUrlHosts()              kumpulan host sah milik lowongan
 *   pageMatchesJob()           fungsi utama: empat aturan kecocokan
 *   isPortalHomeInsteadOfJob() mendeteksi tab di beranda portal, bukan halaman lowongan
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa "acme.bamboohr.com" dan "other.bamboohr.com" tidak dianggap situs yang sama?
 *   J: Domain terdaftar keduanya sama (bamboohr.com) tetapi dipakai ratusan perusahaan. Pada ATS multi-tenant
 *      (TENANT_SUBDOMAIN_ATS_DOMAINS) aturan "same_site" dilewati dan host harus sama persis.
 *   T: Mengapa tidak memakai pustaka daftar sufiks publik (Public Suffix List)?
 *   J: Komentar lama menyebut aturannya sengaja "tanpa daftar sufiks publik penuh". Penggantinya perkiraan sederhana:
 *      SECOND_LEVEL_LABELS (co, com, ac, ...) dan SHARED_HOSTING_SUFFIXES. Risikonya, sufiks yang tidak terdaftar bisa
 *      salah dihitung; karena itu pemeriksaan bersifat menolak bila ragu.
 *   T: Apa yang dicegah isPortalHomeInsteadOfJob?
 *   J: Kasus nyata 3 Des 2026: tab pengguna berada di beranda Dealls (https://dealls.com/), filter pencarian dibaca
 *      sebagai formulir lamaran, dan tombolnya ditekan. Karena hostnya sama, pageMatchesJob lolos; fungsi ini menolaknya.
 */
// apply-channel.ts: PUBLIC_ATS_DOMAINS (daftar ATS publik; diimpor tetapi tidak dipakai langsung di file ini), classifyJobChannel
// (menentukan kanal dan tautan lamaran sebuah lowongan), hostMatchesDomain(host, daftarDomain) (host sama dengan atau subdomain
// dari salah satu domain), sanitizeHttpUrl (menerima hanya URL http/https yang rapi, selain itu null), JobChannelInput (tipe masukan).
import {
  PUBLIC_ATS_DOMAINS,
  classifyJobChannel,
  hostMatchesDomain,
  sanitizeHttpUrl,
  type JobChannelInput,
} from './apply-channel.js'

/**
 * Mengikat halaman yang sedang dibuka ekstensi ke lowongan milik persetujuan (temuan keamanan 4).
 *
 * Tanpa pemeriksaan ini, satu persetujuan untuk lowongan A bisa dipakai menekan Submit di tab mana pun yang
 * sedang aktif. Aturan (fail closed, tanpa daftar sufiks publik penuh):
 *   1. Host halaman sama persis dengan host lowongan (`external_url`, tautan lamaran terpilih, atau tautan ATS
 *      yang ditemukan di deskripsi), mengabaikan awalan `www.`.
 *   2. Domain terdaftar sama (mis. `careers.acme.com` dan `apply.acme.com`). Pada ATS yang tiap perusahaannya
 *      memakai subdomain sendiri (`acme.bamboohr.com`, `acme.wd5.myworkdayjobs.com`) host harus sama persis,
 *      karena domain terdaftarnya dipakai bersama ratusan perusahaan.
 *   3. Lowongan berasal dari situs non-ATS (agregator atau situs karier) dan halaman berada di host ATS yang
 *      dikenal. Bila lowongan sendiri sudah di sebuah ATS, halaman di vendor ATS lain ditolak.
 *   4. Lowongan dan halaman sama-sama di keluarga domain satu portal login yang sama (`jobstreet.co.id` dan
 *      `jobstreet.com`, `kalibrr.id` dan `kalibrr.com`): tautan lama dialihkan ke domain baru oleh portalnya.
 *      Portal lain, atau portal dan situs perusahaan, tetap ditolak.
 * Lowongan tanpa satu pun URL ditolak. LinkedIn diblokir lebih awal oleh pemanggil.
 */

// Daftar yang dibuat otomatis dari berkas bersama project/shared/domains.json (jangan diedit manual di file hasil generate):
// KNOWN_ATS_DOMAINS = domain ATS yang dikenal; LOGIN_PORTAL_FAMILIES = keluarga domain satu portal login (mis. jobstreet.co.id dan jobstreet.com).
import {
  KNOWN_ATS_DOMAINS,
  LOGIN_PORTAL_FAMILIES,
} from './domain-manifest.generated.js'

// Ekspor ulang supaya modul lain bisa mengimpor KNOWN_ATS_DOMAINS dari page-host.ts tanpa tahu file manifest.
export { KNOWN_ATS_DOMAINS }

/** ATS yang memberi tiap perusahaan subdomain sendiri: kecocokan domain saja tidak cukup, host harus sama persis. */
// Daftar domain ATS multi-tenant (satu domain, ratusan perusahaan dengan subdomain masing-masing). Dipakai pageMatchesJob untuk
// melewati aturan "same_site" pada domain ini. Kalau diubah: menghapus satu domain membuat "acme.bamboohr.com" dan
// "evil.bamboohr.com" dianggap situs yang sama sehingga persetujuan satu perusahaan bisa dipakai di perusahaan lain.
const TENANT_SUBDOMAIN_ATS_DOMAINS: readonly string[] = [
  'bamboohr.com',
  'recruitee.com',
  'breezy.hr',
  'jazzhr.com',
  'applytojob.com',
  'teamtailor.com',
  'pinpointhq.com',
  'myworkdayjobs.com',
  'icims.com',
  'taleo.net',
  'successfactors.com',
  'successfactors.eu',
  'keka.com',
  'freshteam.com',
  'personio.de',
  'personio.com',
]

/** Sufiks publik tingkat dua yang lazim; domain terdaftar memakai tiga label di bawahnya (acme.co.id). */
// Label tingkat dua yang lazim sebagai bagian sufiks publik (co.id, ac.id, com.au, ...). Dipakai registrableDomain: bila TLD dua huruf
// dan label sebelumnya ada di sini, domain terdaftar memakai tiga label (acme.co.id, bukan co.id).
const SECOND_LEVEL_LABELS = new Set(['co', 'com', 'net', 'org', 'ac', 'go', 'or', 'web', 'my', 'sch', 'biz', 'edu', 'gov', 'mil', 'ltd', 'plc'])

/** Layanan hosting bersama: subdomainnya milik pihak berbeda, jadi domain terdaftarnya memakai tiga label. */
// Layanan hosting bersama (github.io, vercel.app, ...). Subdomain di bawahnya milik orang berbeda-beda, jadi domain terdaftarnya
// adalah subdomain itu sendiri (user.github.io), bukan github.io.
const SHARED_HOSTING_SUFFIXES: readonly string[] = [
  'github.io',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'blogspot.com',
  'wixsite.com',
  'webflow.io',
  'notion.site',
  'myshopify.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'appspot.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'glitch.me',
  'repl.co',
  'ngrok.io',
  'ngrok-free.app',
  'trycloudflare.com',
]

/**
 * Menyeragamkan hostname untuk perbandingan.
 *
 * Parameter: hostname (boleh null/undefined). Nilai kembali: string huruf kecil, tanpa spasi tepi, tanpa titik penutup
 * (FQDN "example.com." -> "example.com"), dan tanpa awalan "www.". Contoh: " WWW.Acme.com. " -> "acme.com".
 * Kalau diubah: bila "www." tidak dibuang, "www.acme.com" dan "acme.com" dianggap host berbeda (lowongan sering memakai salah satunya).
 */
export function normalizeHost(hostname: string): string {
  return String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '')
}

// Mengenali host berupa IP: pola IPv4 `^\d{1,3}(?:\.\d{1,3}){3}$` (empat kelompok 1-3 angka dipisah titik), atau memuat ":" (IPv6), atau diawali "[".
// Host IP tidak punya "domain terdaftar" yang bermakna, jadi diperlakukan khusus (dikembalikan apa adanya).
const isIpLike = (host: string): boolean => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')

/** Perkiraan domain terdaftar tanpa daftar sufiks publik penuh. IP dan nama satu label dikembalikan apa adanya. */
export function registrableDomain(hostname: string): string {
  // Langkah: (1) normalkan; kosong atau IP -> kembalikan apa adanya; (2) pecah di titik jadi `labels` (buang yang kosong);
  // dua label atau kurang -> gabungkan apa adanya; (3) bila host berakhir pada salah satu SHARED_HOSTING_SUFFIXES -> ambil jumlah
  // label sufiks + 1 dari belakang (`labels.slice(-n)`; indeks negatif = hitung dari belakang); (4) bila TLD dua huruf dan label
  // sebelumnya di SECOND_LEVEL_LABELS (co.id) -> ambil tiga label terakhir; (5) selain itu dua label terakhir.
  // Contoh: "careers.acme.co.id" -> "acme.co.id"; "apply.acme.com" -> "acme.com"; "user.github.io" -> "user.github.io".
  const host = normalizeHost(hostname)
  if (!host || isIpLike(host)) return host
  const labels = host.split('.').filter(Boolean)
  if (labels.length <= 2) return labels.join('.')
  const shared = SHARED_HOSTING_SUFFIXES.find((s) => host === s || host.endsWith(`.${s}`))
  if (shared) return labels.slice(-(shared.split('.').length + 1)).join('.')
  const tld = labels[labels.length - 1]
  const sld = labels[labels.length - 2]
  if (tld.length === 2 && SECOND_LEVEL_LABELS.has(sld)) return labels.slice(-3).join('.')
  return labels.slice(-2).join('.')
}

export const isKnownAtsHostname = (hostname: string): boolean => {
  // Benar bila host tidak kosong, bukan IP, dan sama dengan atau subdomain dari salah satu domain di KNOWN_ATS_DOMAINS. `Boolean(host)`
  // mengubah string menjadi true/false (string kosong = false).
  const host = normalizeHost(hostname)
  return Boolean(host) && !isIpLike(host) && hostMatchesDomain(host, KNOWN_ATS_DOMAINS)
}

// Mengembalikan domain ATS multi-tenant yang cocok dengan host (atau null). `find(...) ?? null` memastikan hasil null, bukan undefined.
const tenantAtsDomain = (hostname: string): string | null =>
  TENANT_SUBDOMAIN_ATS_DOMAINS.find((d) => hostMatchesDomain(normalizeHost(hostname), [d])) ?? null

/** Keluarga portal login untuk host ini (mis. `id.jobstreet.com` -> `jobstreet.com`, `jobstreet.co.id`), atau null. */
// LOGIN_PORTAL_FAMILIES = daftar keluarga domain; fungsi ini mengembalikan array keluarga yang memuat host (sama dengan atau subdomain
// dari anggota keluarga), atau null bila host bukan bagian dari keluarga portal mana pun.
const portalFamily = (hostname: string): readonly string[] | null =>
  LOGIN_PORTAL_FAMILIES.find((family) => hostMatchesDomain(normalizeHost(hostname), family)) ?? null

// Hasil pencocokan, berbentuk union terbedakan (discriminated union) lewat properti `ok`:
//   ok: true  -> rule: 'same_host' (host sama persis), 'same_site' (domain terdaftar sama), 'same_portal' (keluarga portal sama),
//                'known_ats' (lowongan dari situs non-ATS, halaman di host ATS dikenal)
//   ok: false -> rule: 'no_job_url' (lowongan tanpa URL), 'invalid_page_url' (URL halaman tidak valid), 'different_site' (beda situs)
export type PageJobMatch =
  | { ok: true; rule: 'same_host' | 'same_site' | 'same_portal' | 'known_ats' }
  | { ok: false; rule: 'no_job_url' | 'invalid_page_url' | 'different_site' }

/** URL halaman lamaran yang sah untuk lowongan ini: `external_url` ditambah tautan yang dipilih penggolong kanal. */
export function jobUrlHosts(job: JobChannelInput): string[] {
  // Mengumpulkan host dari tiga sumber URL: external_url lowongan, tautan lamaran terpilih (applyUrl), dan tautan lamaran hasil resolusi
  // (resolvedApplyUrl). Tiap URL disaring sanitizeHttpUrl (yang tidak valid dilewati), diambil hostname-nya lewat `new URL(...)`,
  // dinormalkan, dan dimasukkan ke Set agar unik. Hasil: array host unik.
  const classified = classifyJobChannel(job)
  const urls = [job.external_url, classified.applyUrl, classified.resolvedApplyUrl]
  const hosts = new Set<string>()
  for (const raw of urls) {
    const safe = sanitizeHttpUrl(raw)
    if (!safe) continue
    const host = normalizeHost(new URL(safe).hostname)
    if (host) hosts.add(host)
  }
  return [...hosts]
}

/**
 * Memutuskan apakah halaman yang sedang dibuka boleh dipakai untuk mengirim lamaran lowongan ini.
 *
 * Parameter: pageUrl = URL tab aktif (tipe unknown karena datang dari ekstensi); job = data lowongan (boleh null).
 * Nilai kembali: PageJobMatch { ok, rule }.
 * Langkah kerja (berhenti di kecocokan pertama):
 *   1. URL halaman tak valid -> invalid_page_url. Lowongan null atau tanpa URL -> no_job_url.
 *   2. Host halaman sama persis dengan salah satu host lowongan -> same_host.
 *   3. Domain terdaftar sama -> same_site, KECUALI salah satu host berada di ATS multi-tenant (dilewati).
 *   4. Halaman dan lowongan sama-sama anggota satu keluarga portal login -> same_portal.
 *   5. Lowongan tidak berasal dari ATS dikenal, tetapi halaman berada di host ATS dikenal -> known_ats.
 *   6. Selain itu -> different_site (ditolak).
 * Efek samping: tidak ada. `new URL(safePage)` aman karena sanitizeHttpUrl sudah memvalidasi.
 * Kalau diubah: menghapus pengecualian multi-tenant (langkah 3) membuka celah lintas perusahaan pada ATS bersama; mengganti
 * `ok: false` default menjadi true membuat semua halaman diizinkan (fail open) dan menghapus perlindungan ini.
 */
export function pageMatchesJob(pageUrl: unknown, job: JobChannelInput | null | undefined): PageJobMatch {
  const safePage = sanitizeHttpUrl(pageUrl)
  if (!safePage) return { ok: false, rule: 'invalid_page_url' }
  const pageHost = normalizeHost(new URL(safePage).hostname)
  if (!pageHost) return { ok: false, rule: 'invalid_page_url' }
  if (!job) return { ok: false, rule: 'no_job_url' }

  // Padanan dalam bahasa sehari-hari: apakah host halaman termasuk salah satu host lowongan? `includes` pada array string.
  const jobHosts = jobUrlHosts(job)
  if (jobHosts.length === 0) return { ok: false, rule: 'no_job_url' }

  if (jobHosts.includes(pageHost)) return { ok: true, rule: 'same_host' }

  const pageSite = registrableDomain(pageHost)
  // Aturan "same_site": bandingkan domain terdaftar tiap host lowongan dengan domain terdaftar halaman. `continue` = lanjut ke elemen
  // berikutnya bila tidak cocok atau bila salah satu host ATS multi-tenant (perusahaan lain berbagi domain yang sama).
  for (const jobHost of jobHosts) {
    if (registrableDomain(jobHost) !== pageSite) continue
    // Domain yang sama belum cukup di ATS multi-tenant: perusahaan lain berbagi domain itu.
    if (tenantAtsDomain(jobHost) || tenantAtsDomain(pageHost)) continue
    return { ok: true, rule: 'same_site' }
  }

  // Aturan "same_portal": halaman berada di keluarga portal, dan SALAH SATU host lowongan berada di keluarga yang sama
  // (perbandingan referensi array `===` valid karena portalFamily mengembalikan elemen daftar yang sama).
  const pageFamily = portalFamily(pageHost)
  if (pageFamily && jobHosts.some((h) => portalFamily(h) === pageFamily)) return { ok: true, rule: 'same_portal' }

  // Aturan "known_ats": hanya berlaku bila lowongan BUKAN di ATS (agregator atau situs karier), supaya halaman di vendor ATS lain tidak lolos.
  const jobOnAts = jobHosts.some((h) => isKnownAtsHostname(h))
  if (!jobOnAts && isKnownAtsHostname(pageHost)) return { ok: true, rule: 'known_ats' }

  return { ok: false, rule: 'different_site' }
}

// STATUS UAT-045: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-handoff-uat045.test.ts) | E2E BELUM
/**
 * Tab ada di beranda portal lowongan, bukan di halaman lowongannya: host sama, path halaman `/`, padahal URL lowongan
 * punya path sendiri. Contoh nyata 3 Des 2026: sesudah responden mendaftar akun, Dealls membawa tab ke `https://dealls.com/`,
 * filter pencarian di beranda (Level, Jenis, Urutkan) dibaca sebagai formulir lamaran, lalu tombol kirim ditekan.
 * `pageMatchesJob` hanya mencocokkan host, jadi beranda lolos sebagai `same_host`. Fungsi ini menutup celah itu.
 */
export function isPortalHomeInsteadOfJob(pageUrl: unknown, job: JobChannelInput | null | undefined): boolean {
  // Langkah: (1) URL halaman tidak valid atau lowongan null -> false. (2) Path halaman (tanpa garis miring di ujung) harus kosong, yaitu
  // berada di "/" (beranda). (3) Untuk tiap URL lowongan di host yang SAMA dengan halaman: bila lowongan punya path sendiri -> true
  // (pengguna ada di beranda padahal lowongan ada di halaman khusus). (4) Selain itu false.
  // `replace(/\/+$/, '')` membuang satu atau lebih garis miring di akhir. Kalau diubah: bila fungsi ini selalu false, beranda portal kembali
  // lolos sebagai `same_host` seperti bug UAT-045.
  const safePage = sanitizeHttpUrl(pageUrl)
  if (!safePage || !job) return false
  const page = new URL(safePage)
  if (page.pathname.replace(/\/+$/, '') !== '') return false
  const pageHost = normalizeHost(page.hostname)
  const classified = classifyJobChannel(job)
  for (const raw of [job.external_url, classified.applyUrl, classified.resolvedApplyUrl]) {
    const safeJob = sanitizeHttpUrl(raw)
    if (!safeJob) continue
    const jobUrl = new URL(safeJob)
    if (normalizeHost(jobUrl.hostname) !== pageHost) continue
    if (jobUrl.pathname.replace(/\/+$/, '') !== '') return true
  }
  return false
}
