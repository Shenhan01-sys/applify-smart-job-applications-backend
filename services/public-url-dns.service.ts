/*
 * =====================================================================================================
 * services/public-url-dns.service.ts  |  PROTEKSI DNS REBINDING / SSRF UNTUK URL LOWONGAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Backend kadang membuka URL yang diberikan pihak luar (halaman lowongan hasil pencarian atau tempelan pengguna). Penyerang
 *   dapat membuat nama domain yang menunjuk ke alamat internal (mis. 127.0.0.1 atau 169.254.169.254, alamat metadata cloud)
 *   supaya server membuka sumber daya internal: serangan SSRF/DNS rebinding. File ini meresolusi nama host lewat DNS dan
 *   MENOLAK URL bila salah satu alamat IP hasilnya privat, loopback, link-local, CGNAT, ULA IPv6, atau IPv4-mapped privat.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/job-ingest.service.ts (publicUrlsNoDnsRebind; rute POST /api/automation/search lewat
 *   automation.service.ts), services/job-detail.service.ts (enrichJob; rute POST /api/jobs/:id/enrich di api/routes/jobs.ts),
 *   dan services/off-portal-page-fetch.ts (pembaca halaman tempelan; rute POST /api/jobs/off-portal/parse). File ini memanggil
 *   isPublicHttpUrl() dari services/apply-channel.ts untuk cek teks URL. Tes: tests/public-url-dns.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip rule validasi `url` + custom rule "bukan alamat internal" yang meresolusi DNS (seperti paket pencegah SSRF),
 *   dipanggil sebelum `Http::get($url)`.
 *
 * DAFTAR ISI
 *   DnsAddressRecord, DnsLookupFn, defaultLookup   bentuk hasil DNS dan fungsi resolver (bisa diganti saat tes)
 *   parseIpv4(), isPrivateIpv4()                  pemeriksaan IPv4
 *   isPrivateOrReservedIp()                       pemeriksaan IPv4 dan IPv6
 *   DnsCheckResult                                bentuk hasil
 *   verifyPublicUrlDns()                          fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa cukup satu alamat privat untuk menolak?
 *   J: Satu nama bisa punya beberapa alamat A/AAAA; penyerang bisa menyelipkan satu alamat internal. Menolak bila SATU SAJA privat
 *      menutup celah itu (`addresses.some(...)`).
 *   T: Mengapa DNS diperiksa padahal teks URL sudah dicek?
 *   J: isPublicHttpUrl hanya melihat teks (bukan IP literal, bukan .local). Nama domain yang tampak publik tetap bisa
 *      di-resolve ke IP privat; hanya resolusi DNS yang membuktikannya.
 *   T: Bagaimana bila DNS lambat?
 *   J: Dibatasi timeout (bawaan 4 detik) lewat Promise.race; lewat batas -> hasil dns_lookup_failed (ditolak).
 */
/**
 * Proteksi DNS rebinding untuk URL lowongan publik (47.3 P1-06 & 48.4 BS-P3-09).
 *
 * `isPublicHttpUrl` hanya memeriksa teks URL (host bukan IP literal dan bukan akhiran `.local`/`.internal`).
 * Modul ini melengkapi dengan resolusi DNS (semua catatan A & AAAA): bila SATU SAJA alamat IP hasil
 * resolusi termasuk rentang privat, loopback, link-local (termasuk metadata cloud 169.254.169.254),
 * CGNAT, ULA IPv6, atau IPv4-mapped privat (`::ffff:127.0.0.1`), URL ditolak.
 */

// Modul bawaan Node.js: `dns/promises` = resolusi DNS berbasis Promise (`lookup` diberi alias dnsLookup); `net.isIP(teks)` mengembalikan 4, 6,
// atau 0 (bukan IP). isPublicHttpUrl = pemeriksaan teks URL dasar (bukan IP literal, bukan .local/.internal) dari apply-channel.ts.
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPublicHttpUrl } from './apply-channel.js'

// Satu catatan hasil DNS: address = alamat IP (string), family = 4 atau 6 (opsional).
export interface DnsAddressRecord {
  address: string  // alamat IP
  family?: number  // 4 atau 6 (opsional)
}

// Tipe fungsi resolver: menerima hostname, mengembalikan Promise daftar catatan. Tipe ini ada supaya tes bisa menyuntikkan resolver palsu
// tanpa jaringan (dependency injection).
export type DnsLookupFn = (hostname: string) => Promise<DnsAddressRecord[]>

// Resolver bawaan: `dnsLookup(host, { all: true, verbatim: true })`. `all: true` = kembalikan SEMUA alamat (bukan hanya satu);
// `verbatim: true` = urutan persis seperti dari DNS (tanpa menaruh IPv4 di depan). Hasilnya dipetakan ke { address, family }.
const defaultLookup: DnsLookupFn = async (hostname: string) => {
  // Resolusi DNS: semua alamat, urutan asli.
  const rows = await dnsLookup(hostname, { all: true, verbatim: true })
  // Petakan ke alamat dan keluarga.
  return rows.map((r) => ({ address: r.address, family: r.family }))
}

/**
 * Memecah IPv4 menjadi empat angka. Nilai kembali: tuple [a, b, c, d] atau null bila bentuknya tidak valid (bukan 4 bagian, atau bagian
 * bukan bilangan bulat 0-255). `nums as [number, number, number, number]` = pernyataan tipe tuple.
 */
function parseIpv4(ip: string): [number, number, number, number] | null {
  // Pecah menjadi bagian-bagian di tiap titik.
  const parts = ip.split('.')
  // Bukan 4 bagian: bukan IPv4 yang valid.
  if (parts.length !== 4) return null
  // Ubah tiap bagian ke angka.
  const nums = parts.map((p) => Number(p))
  // Ada bagian yang bukan bilangan bulat 0 sampai 255: tidak valid.
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  // Kembalikan empat angka.
  return nums as [number, number, number, number]
}

/**
 * Apakah IPv4 termasuk rentang yang tidak boleh diakses dari luar: 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback),
 * 169.254.0.0/16 (link-local dan metadata cloud), 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24,
 * 203.0.113.0/24, serta 224.0.0.0 ke atas (multicast dan cadangan). Notasi /8, /12, dst. = jumlah bit awal yang tetap.
 * IPv4 yang tidak bisa diparse dianggap privat (fail closed). Kalau diubah: menghapus satu baris membuka satu rentang internal untuk diakses.
 */
function isPrivateIpv4(ip: string): boolean {
  // Urai oktet.
  const oct = parseIpv4(ip)
  // Tidak valid: anggap privat (aman).
  if (!oct) return true
  // Tiga oktet pertama.
  const [a, b, c] = oct
  if (a === 0) return true // 0.0.0.0/8 ("this" network)
  if (a === 10) return true // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  // Lolos semua rentang privat: publik.
  return false
}

/** True bila alamat IP (IPv4 atau IPv6) termasuk privat, loopback, link-local, atau cadangan non-publik. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  // Langkah: (1) bersihkan teks: huruf kecil, buang kurung siku IPv6 di tepi (`/^\[|\]$/g`), buang zona "%eth0" (`indexOf('%')`);
  // (2) `isIP` menentukan jenis: 4 -> isPrivateIpv4; bukan 6 -> true (tidak valid dianggap privat); (3) IPv6: "::" dan "::1" privat;
  // (4) IPv4-mapped (`::ffff:...`): bentuk titik ("::ffff:127.0.0.1") diperiksa sebagai IPv4; bentuk heksa ("::ffff:7f00:1") dua kelompok
  // dikonversi ke 4 byte (`>> 8` geser 8 bit, `& 0xff` ambil 8 bit terbawah) lalu diperiksa sebagai IPv4; selain itu privat;
  // (5) ambil kelompok heksa pertama dan periksa dengan topeng bit: `& 0xfe00 === 0xfc00` = fc00::/7 (Unique Local), `& 0xffc0 === 0xfe80` =
  // fe80::/10 (link-local), `& 0xff00 === 0xff00` = ff00::/8 (multicast), serta awalan 2001:db8: (rentang dokumentasi). Selain itu publik.
  // Bersihkan: huruf kecil, buang kurung siku.
  const ip = String(rawIp ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  // Posisi penanda zona IPv6 (misalnya %eth0).
  const zoneIdx = ip.indexOf('%')
  // Buang zona.
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip
  // Jenis IP: 4, 6, atau 0 (bukan IP).
  const kind = isIP(clean)
  // IPv4: periksa rentang privat.
  if (kind === 4) return isPrivateIpv4(clean)
  // Bukan IP valid: anggap privat.
  if (kind !== 6) return true

  // Loopback / unspecified
  if (clean === '::' || clean === '::1') return true
  // IPv4-mapped IPv6 (::ffff:127.0.0.1 atau hex ::ffff:7f00:1)
  if (clean.startsWith('::ffff:')) {
    // Bagian setelah ::ffff:.
    const rest = clean.slice('::ffff:'.length)
    // Bentuk titik (::ffff:127.0.0.1): periksa sebagai IPv4.
    if (isIP(rest) === 4) return isPrivateIpv4(rest)
    // Bentuk heksa (::ffff:7f00:1): pecah dua bagian.
    const hexParts = rest.split(':')
    // Dua bagian heksa.
    if (hexParts.length === 2) {
      // Bagian atas.
      const hi = parseInt(hexParts[0], 16)
      // Bagian bawah.
      const lo = parseInt(hexParts[1], 16)
      // Keduanya angka.
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        // Ubah ke empat byte IPv4 (geser 8 bit dan ambil 8 bit terbawah).
        const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
        // Periksa sebagai IPv4.
        return isPrivateIpv4(mapped)
      }
    }
    // Bentuk IPv4-mapped yang lain: anggap privat.
    return true
  }
  // Unique Local Address fc00::/7 (fc.. / fd..), Link-local fe80::/10 (fe80..febf), Multicast ff00::/8
  const firstHextet = parseInt(clean.split(':')[0] || '0', 16)
  // Bukan angka heksa: anggap privat.
  if (Number.isNaN(firstHextet)) return true
  if ((firstHextet & 0xfe00) === 0xfc00) return true // fc00::/7
  if ((firstHextet & 0xffc0) === 0xfe80) return true // fe80::/10
  if ((firstHextet & 0xff00) === 0xff00) return true // ff00::/8
  if (clean.startsWith('2001:db8:')) return true // dokumentasi
  // Lolos semua: publik.
  return false
}

// Hasil verifikasi: ok (boleh/tidak), reason (alasan penolakan: invalid_url, dns_lookup_failed, dns_empty, private_ip_resolved), addresses
// (alamat yang ditemukan, berguna untuk log).
export interface DnsCheckResult {
  ok: boolean  // boleh dipakai atau tidak
  reason?: 'invalid_url' | 'dns_lookup_failed' | 'dns_empty' | 'private_ip_resolved'  // alasan penolakan
  addresses: string[]  // alamat yang ditemukan (untuk log)
}

/**
 * Verifikasi bahwa URL lowongan publik tidak beresolusi ke IP privat/internal (pencegahan DNS rebinding).
 */
export async function verifyPublicUrlDns(
  rawUrl: unknown,
  opts: { lookup?: DnsLookupFn; timeoutMs?: number } = {}
): Promise<DnsCheckResult> {
  if (!isPublicHttpUrl(rawUrl)) {
    // URL dasar tidak lolos: invalid_url.
    return { ok: false, reason: 'invalid_url', addresses: [] }
  }
  // Langkah kerja verifyPublicUrlDns:
  //   1. Teks URL tidak lolos isPublicHttpUrl -> invalid_url. Ambil hostname huruf kecil, buang titik penutup (`/\.+$/`).
  //   2. Resolusi DNS dengan batas waktu: `Promise.race([lookup, janjiTimeout])` mengambil yang selesai lebih dulu. Galat atau timeout ->
  //      dns_lookup_failed (ditolak). Blok `finally` membersihkan timer agar tidak menahan event loop.
  //   3. Ubah catatan jadi daftar alamat (buang yang kosong). Kosong -> dns_empty.
  //   4. Bila ada SATU SAJA alamat privat -> private_ip_resolved (ditolak, addresses tetap dikembalikan). Selain itu ok: true.
  // Efek samping: permintaan DNS keluar. Kalau diubah: mengganti `.some` menjadi `.every` hanya menolak bila SEMUA alamat privat, sehingga
  // satu alamat internal yang diselipkan penyerang lolos.
  const host = new URL(String(rawUrl)).hostname.toLowerCase().replace(/\.+$/, '')
  // Resolver: suntikan (tes) atau bawaan.
  const lookupFn = opts.lookup ?? defaultLookup
  // Batas waktu bawaan 4 detik.
  const timeoutMs = opts.timeoutMs ?? 4_000

  // Catatan DNS hasil resolusi.
  let records: DnsAddressRecord[]
  // Pewaktu dibersihkan setelah balapan selesai: tanpa ini setiap cek menahan event loop hingga timeoutMs.
  // `ReturnType<typeof setTimeout>` = tipe apa pun yang dikembalikan setTimeout (berbeda di Node dan browser). `| undefined` = belum diisi.
  let timer: ReturnType<typeof setTimeout> | undefined
  // try: resolusi bisa gagal atau melewati batas waktu.
  try {
    // Balapan: resolusi DNS melawan pewaktu.
    records = await Promise.race([
      lookupFn(host),  // resolusi DNS
      // Promise<never> = Promise yang tidak pernah berhasil (hanya menolak): berfungsi sebagai "pewaktu" yang menolak setelah timeoutMs.
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns_timeout')), timeoutMs)  // pewaktu menolak setelah timeoutMs
      }),
    ])
  } catch {  // resolusi gagal atau timeout
    // Gagal: dns_lookup_failed.
    return { ok: false, reason: 'dns_lookup_failed', addresses: [] }
  } finally {  // selalu jalan
    // Bersihkan pewaktu.
    if (timer) clearTimeout(timer)
  }

  // Daftar alamat (kosong bila catatan bukan larik).
  const addresses = (Array.isArray(records) ? records : [])
    .map((r) => String(r?.address ?? '').trim())  // ambil teks alamat
    .filter(Boolean)  // buang yang kosong
  // Tidak ada alamat: dns_empty.
  if (addresses.length === 0) {
    // Gagal.
    return { ok: false, reason: 'dns_empty', addresses: [] }
  }
  // Satu saja alamat privat: tolak (alamat internal yang diselipkan penyerang).
  if (addresses.some((addr) => isPrivateOrReservedIp(addr))) {
    // Gagal: private_ip_resolved.
    return { ok: false, reason: 'private_ip_resolved', addresses }
  }
  // Lolos: ok beserta alamat.
  return { ok: true, addresses }
}
