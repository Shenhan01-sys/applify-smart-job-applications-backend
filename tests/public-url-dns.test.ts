// Tes unit untuk services/public-url-dns.service.ts, job-detail.service.ts, dan job-ingest.service.ts: perlindungan SSRF dan DNS rebinding.
// Jenis: unit murni dengan fungsi lookup DNS palsu, tanpa jaringan. Jalankan: npx tsx --test tests/public-url-dns.test.ts
// Latar: server tidak boleh disuruh membuka alamat internal (IP privat, metadata cloud) lewat URL lowongan. Padanan Laravel: aturan validasi URL 'active_url' + blokir IP privat.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { isPrivateOrReservedIp, verifyPublicUrlDns } from '../services/public-url-dns.service.js'  // isPrivateOrReservedIp: cek satu IP; verifyPublicUrlDns: cek hasil DNS suatu URL
import { fetchJobDetailResult } from '../services/job-detail.service.js'  // pengambil detail lowongan, yang harus menolak tujuan privat
import { publicUrlsNoDnsRebind } from '../services/job-ingest.service.js'  // penyaring daftar lowongan yang URL-nya beresolusi ke IP privat

// Perilaku: semua rentang IP privat, loopback, metadata cloud, link-local, dan IPv6 lokal ditolak.
test('P1-06 / BS-P3-09: isPrivateOrReservedIp mengenali seluruh rentang IP privat, loopback, metadata, dan IPv6-mapped', () => {
  for (const priv of [  // daftar IP yang harus dianggap privat atau tercadang
    '127.0.0.1',  // alamat loopback IPv4
    '10.0.0.5',  // kelas A privat
    '172.16.0.1',  // kelas B privat
    '172.31.255.254',
    '192.168.1.1',  // kelas C privat
    '169.254.169.254',  // alamat metadata cloud (AWS/GCP)
    '100.64.0.1',  // carrier-grade NAT
    '0.0.0.0',  // alamat nol
    '224.0.0.1',  // multicast
    '::1',  // loopback IPv6
    '::',
    'fc00::1',  // unique local IPv6
    'fd12:3456::1',
    'fe80::1',  // link-local IPv6
    '::ffff:127.0.0.1',  // IPv4 yang dibungkus IPv6
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isPrivateOrReservedIp(priv), true, `${priv} harus ditolak`)  // semua harus true
  }

  // Kebalikannya: IP publik harus diterima.
  for (const pub of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateOrReservedIp(pub), false, `${pub} harus diterima sebagai publik`)  // semua harus false
  }
})

// Perilaku: domain publik yang salah satu hasil DNS-nya IP privat ditolak (serangan DNS rebinding).
test('P1-06 / BS-P3-09: verifyPublicUrlDns menolak domain publik yang beresolusi ke IP privat (DNS rebinding)', async () => {
  const rebindLookup = async () => [{ address: '93.184.216.34' }, { address: '169.254.169.254' }]  // lookup palsu: satu IP publik dan satu IP metadata
  const bad = await verifyPublicUrlDns('https://careers.rebind.example/job/1', { lookup: rebindLookup })  // verifikasi atas URL contoh
  assert.equal(bad.ok, false)  // ditolak
  assert.equal(bad.reason, 'private_ip_resolved')  // alasan: IP privat ikut terselesaikan

  const goodLookup = async () => [{ address: '93.184.216.34' }]  // lookup palsu: hanya IP publik
  const good = await verifyPublicUrlDns('https://careers.example.com/job/1', { lookup: goodLookup })
  assert.equal(good.ok, true)  // diterima

  // Integrasi ke fetchJobDetailResult: blokir sebelum fetch dijalankan bila DNS mengarah ke 127.0.0.1
  // Perilaku: pengambil detail lowongan tidak memanggil fetch bila DNS menunjuk IP privat.
  let fetched = false
  const res = await fetchJobDetailResult(  // penanda: apakah fetch dipanggil
    'jobstreet',
    'https://id.jobstreet.com/id/job/123456',
    (async () => {  // fetch palsu yang mencatat panggilan
      fetched = true
      return new Response('<html></html>', { status: 200 })
    }) as typeof fetch,
    { dnsLookup: async () => [{ address: '127.0.0.1' }] }  // DNS palsu menunjuk alamat loopback
  )
  assert.equal(res.ok, false)  // hasil gagal
  assert.equal(res.reason, 'unsupported')  // alasan unsupported
  assert.equal(fetched, false, 'fetch tidak boleh dipanggil saat DNS rebinding terdeteksi')  // fetch tidak pernah dipanggil

  // Integrasi ke publicUrlsNoDnsRebind di ingesti
  // Perilaku: penyaring ingest membuang lowongan yang URL-nya beresolusi ke IP privat.
  const kept = await publicUrlsNoDnsRebind(
    { id: '1', title: 'Dev', company: 'PT', location: 'Jakarta', url: 'https://evil.rebind.example/job', platform: 'web' } as any,
    { lookup: async () => [{ address: '10.0.0.8' }] }  // DNS palsu menunjuk 10.0.0.8 (privat)
  )
  assert.equal(kept, null)  // lowongan dibuang (null)
})
