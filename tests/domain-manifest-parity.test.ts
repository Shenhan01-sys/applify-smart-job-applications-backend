// Tes paritas: daftar domain ATS dan portal login di shared/domains.json harus sama dengan salinan hasil generator di backend, worker, frontend, dan ekstensi (termasuk izin host di manifest ekstensi).
// Tes pembaca file: membaca beberapa repo bersaudara dari disk. Bila repo ekstensi atau frontend tidak ada di sebelah backend, bagiannya dilewati. Padanan Laravel: tes konsistensi konfigurasi lintas modul. Jalankan: npx tsx --test tests/domain-manifest-parity.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { existsSync, readFileSync } from 'node:fs'  // Impor existsSync, readFileSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import * as backendManifest from '../services/domain-manifest.generated.js'  // Impor * as backendManifest dari ../services/domain-manifest.generated.js
import { CORPORATE_COMPLEX_ATS_DOMAINS, classifyJobChannel, isTestPortalUrl, routesToExtension } from '../services/apply-channel.js'  // Impor CORPORATE_COMPLEX_ATS_DOMAINS, classifyJobChannel, isTest... dari ../services/apply-channel.js

const __dirname = path.dirname(fileURLToPath(import.meta.url))  // Folder tes saat ini
const ROOT = path.resolve(__dirname, '..', '..')  // Akar monorepo (satu tingkat di atas backend)

/**
 * BS-P2-04 & J5-06 (audit 26 Nov 2026):
 *   - Kelima daftar domain di domain-manifest.generated.ts harus sama persis dengan shared/domains.json.
 *   - Salinan di worker dan frontend (bila hadir di pohon kerja) harus identik dengan shared/domains.json.
 *   - Klasifikasi /uji-portal dan host luar EXTENSION_HOST_DOMAINS konsisten antara backend dan frontend.
 */

// Tes: manifes domain backend sama persis dengan shared/domains.json (sumber kebenaran tunggal)
test('BS-P2-04: domain-manifest.generated.ts backend sama persis dengan shared/domains.json', () => {
  const sharedPath = path.join(ROOT, 'shared', 'domains.json')  // Path sumber kebenaran
  assert.equal(existsSync(sharedPath), true, `shared/domains.json harus ada di ${sharedPath}`)  // Cek: existsSync(sharedPath) sama dengan true
  const spec = JSON.parse(readFileSync(sharedPath, 'utf8'))  // Baca JSON domain

  const expectedKnownAts = [...spec.publicAtsDomains, ...spec.extraKnownAtsDomains]  // Gabungan domain ATS yang dikenal
  assert.deepEqual([...backendManifest.PUBLIC_ATS_DOMAINS], spec.publicAtsDomains)  // Cek: [...backendManifest.PUBLIC_ATS_DOMAINS] berisi sama persis dengan spec.publicAtsDomains
  assert.deepEqual([...backendManifest.KNOWN_ATS_DOMAINS], expectedKnownAts)  // Cek: [...backendManifest.KNOWN_ATS_DOMAINS] berisi sama persis dengan expectedKnownAts
  assert.deepEqual([...backendManifest.EXTENSION_LOGIN_PORTAL_DOMAINS], spec.extensionLoginPortalDomains)  // Domain portal login ekstensi harus sama
  assert.deepEqual([...backendManifest.OTHER_AUTH_PORTAL_DOMAINS], spec.otherAuthPortalDomains)  // Domain portal auth lain harus sama
  assert.deepEqual(backendManifest.LOGIN_PORTAL_FAMILIES, spec.loginPortalFamilies)  // Cek: backendManifest.LOGIN_PORTAL_FAMILIES berisi sama persis dengan spec.loginPortalFamilies
})

// Tes: salinan manifes di worker, frontend, dan ekstensi identik, dan izin host manifest ekstensi cocok
test('BS-P2-04: salinan domainManifest.generated.ts di worker, frontend, dan ekstensi identik serta manifest ekstensi terjaga (J5-08)', () => {
  const backendSrc = readFileSync(path.join(ROOT, 'backend', 'services', 'domain-manifest.generated.ts'), 'utf8')  // Isi manifes backend
  const extRootCandidates = [path.join(ROOT, 'extension'), path.resolve(ROOT, '..', '..', 'extension')]  // Kandidat folder ekstensi
  const extRoot = extRootCandidates.find((p) => existsSync(path.join(p, 'src', 'lib', 'domainManifest.generated.ts')))  // Pilih yang ada

  const siblingPaths = [  // Daftar salinan manifes di repo lain
    path.join(ROOT, 'worker', 'src', 'lib', 'domainManifest.generated.ts'),
    path.join(ROOT, 'applify-smart-job-applications', 'src', 'lib', 'domainManifest.generated.ts'),
    ...(extRoot ? [path.join(extRoot, 'src', 'lib', 'domainManifest.generated.ts')] : []),
  ]
  for (const p of siblingPaths) {  // Lewati salinan yang tidak ada
    if (!existsSync(p)) continue
    assert.equal(readFileSync(p, 'utf8'), backendSrc, `Salinan ${p} menyimpang dari backend/services/domain-manifest.generated.ts`)  // Cek: readFileSync(p, 'utf8') sama dengan backendSrc
  }

  // J5-08: verifikasi juga EXTERNAL_AUTH_PORTAL_MAP, pemisahan host auth eksternal, dan optional_host_permissions manifest ekstensi.
  const spec = JSON.parse(readFileSync(path.join(ROOT, 'shared', 'domains.json'), 'utf8'))
  assert.deepEqual(backendManifest.EXTERNAL_AUTH_PORTAL_MAP, spec.externalAuthPortalMap)  // Peta portal auth eksternal harus sama
  const knownAts = new Set([...spec.publicAtsDomains, ...spec.extraKnownAtsDomains])  // Himpunan ATS yang dikenal
  const loginPortals = new Set<string>(spec.extensionLoginPortalDomains)  // Himpunan portal login
  for (const d of knownAts) {  // Cek setiap domain
    assert.equal(loginPortals.has(d), false, `Domain ${d} tidak boleh masuk ATS dan portal login sekaligus`)  // Cek: loginPortals.has(d) sama dengan false
  }
  const externalAuthHosts = Object.values(spec.externalAuthPortalMap).flat() as string[]  // Host auth eksternal
  for (const h of externalAuthHosts) {  // Cek setiap host
    assert.equal(knownAts.has(h) || loginPortals.has(h), false, `Host auth eksternal ${h} tidak boleh masuk izin pengisian`)  // Cek: (knownAts.has(h) || loginPortals.has(h)) sama dengan false
  }
  if (extRoot && existsSync(path.join(extRoot, 'manifest.json'))) {  // Bila manifest ekstensi ada
    const manifest = JSON.parse(readFileSync(path.join(extRoot, 'manifest.json'), 'utf8'))  // Baca manifest.json
    const expectedPerms: string[] = []  // Izin host yang diharapkan
    for (const d of [...backendManifest.KNOWN_ATS_DOMAINS, ...backendManifest.EXTENSION_LOGIN_PORTAL_DOMAINS]) {  // Susun izin dari daftar domain
      expectedPerms.push(`https://${d}/*`, `https://*.${d}/*`)
    }
    // Ekstensi lama memakai optional_host_permissions, ekstensi sekarang memakai host_permissions (tanpa tanya izin per
    // situs). Tes menerima keduanya: setiap domain ATS dan portal login wajib terdaftar, dan satu-satunya tambahan yang
    // boleh ada hanya origin API (entri pertama host_permissions) dan Google Form publik berbasis path.
    const declared: string[] = [...(manifest.host_permissions ?? []), ...(manifest.optional_host_permissions ?? [])]
    const declaredSet = new Set(declared)  // Izin yang dideklarasikan
    const expectedSet = new Set(expectedPerms)  // Izin yang diharapkan
    for (const p of expectedSet) {  // Setiap izin yang diharapkan harus ada
      assert.equal(declaredSet.has(p), true, `Manifest ekstensi tidak memuat izin host ${p}`)  // Cek: declaredSet.has(p) sama dengan true
    }
    const allowedExtras = new Set<string>(['https://docs.google.com/forms/*'])  // Tambahan yang diperbolehkan
    if (typeof manifest.host_permissions?.[0] === 'string') allowedExtras.add(manifest.host_permissions[0])  // Izin pertama dari manifest ikut diizinkan
    // REQ-033 / UAT-011 (keputusan Hans 3 Des 2026): `<all_urls>` wajib untuk tangkapan layar run dari /approvals, hanya
    // sebagai entri TERAKHIR host_permissions (aturan yang sama dengan extension/scripts/storeCheck.mjs).
    const hostPerms: string[] = manifest.host_permissions ?? []
    if (hostPerms[hostPerms.length - 1] === '<all_urls>') allowedExtras.add('<all_urls>')  // Izin semua URL ikut diizinkan bila terakhir
    assert.equal(hostPerms.indexOf('<all_urls>') === -1 || hostPerms.indexOf('<all_urls>') === hostPerms.length - 1, true, '`<all_urls>` hanya boleh entri terakhir host_permissions')  // Cek: `<all_urls>` hanya boleh entri terakhir host_permissions
    for (const p of declaredSet) {  // Izin yang tidak diharapkan harus ditolak
      if (expectedSet.has(p)) continue
      assert.equal(allowedExtras.has(p), true, `Manifest ekstensi memuat izin host di luar daftar ATS dan portal login: ${p}`)  // Cek: allowedExtras.has(p) sama dengan true
    }
    for (const h of externalAuthHosts) {  // Host auth eksternal tidak boleh jadi izin host
      assert.equal(declaredSet.has(`https://${h}/*`) || declaredSet.has(`https://*.${h}/*`), false, `Host auth eksternal ${h} tidak boleh ada di manifest ekstensi`)
    }
  }
})

// Tes: domain yang tumpang tindih antara ATS tambahan dan portal auth lain wajib ditandai kompleks
test('E2E-07: setiap domain tumpang tindih extraKnownAtsDomains & otherAuthPortalDomains ditandai eksperimental pada klasifikasi', () => {
  const spec = JSON.parse(readFileSync(path.join(ROOT, 'shared', 'domains.json'), 'utf8'))  // Baca JSON domain
  const otherAuth = new Set<string>(spec.otherAuthPortalDomains)  // Himpunan portal auth lain
  const overlapped = (spec.extraKnownAtsDomains as string[]).filter((d) => otherAuth.has(d))  // Domain yang tumpang tindih
  assert.ok(overlapped.length > 0)  // Cek: overlapped.length > 0 bernilai benar
  for (const domain of overlapped) {  // Untuk tiap domain tumpang tindih
    assert.equal(  // Harus masuk daftar ATS korporat kompleks
      (CORPORATE_COMPLEX_ATS_DOMAINS as readonly string[]).includes(domain),
      true,
      `Domain tumpang tindih ${domain} wajib masuk CORPORATE_COMPLEX_ATS_DOMAINS`,
    )
    const classified = classifyJobChannel({ external_url: `https://jobs.${domain}/career/123` })  // Klasifikasi lowongan di domain itu
    assert.equal(classified.extensionSupported, true)  // Cek: classified.extensionSupported sama dengan true
    assert.equal(classified.experimentalExtension, true)  // Cek: classified.experimentalExtension sama dengan true
    assert.match(classified.reason, /eksperimental/i)  // Cek: classified.reason cocok dengan pola /eksperimental/i
    assert.match(classified.reason, /manual/i)  // Cek: classified.reason cocok dengan pola /manual/i
  }
})

// Tes: /uji-portal diklasifikasikan worker non-ekstensi dan situs luar tidak didukung ekstensi
test('J5-06 & J5-02: /uji-portal diklasifikasikan worker non-ekstensi dan situs luar tidak extensionSupported', () => {
  const ujiUrl = 'https://applify-smart-job-applications.vercel.app/uji-portal'  // URL portal uji
  assert.equal(isTestPortalUrl(ujiUrl), true)  // Cek: isTestPortalUrl(ujiUrl) sama dengan true
  assert.equal(isTestPortalUrl('https://applify-smart-job-applications.vercel.app/jobs'), false)  // URL non-portal uji bukan portal uji
  const uji = classifyJobChannel({ platform_source: 'uji', external_url: ujiUrl })  // Klasifikasi portal uji
  assert.equal(uji.channel, 'external_web')  // Cek: uji.channel sama dengan 'external_web'
  assert.equal(uji.autoWorkerSupported, true)  // Cek: uji.autoWorkerSupported sama dengan true
  assert.equal(uji.extensionSupported, false)  // Cek: uji.extensionSupported sama dengan false
  assert.equal(routesToExtension(uji), false)  // Cek: routesToExtension(uji) sama dengan false

  const unknown = classifyJobChannel({ platform_source: 'other', external_url: 'https://karir.perusahaan-lokal.id/loker/1' })  // Situs tak dikenal
  assert.equal(unknown.channel, 'external_web')  // Cek: unknown.channel sama dengan 'external_web'
  assert.equal(unknown.extensionSupported, false)  // Cek: unknown.extensionSupported sama dengan false
  assert.equal(routesToExtension(unknown), false)  // Cek: routesToExtension(unknown) sama dengan false

  // REQ-059: Teamtailor pindah ke ATS publik (worker lebih dulu). Contoh host ATS yang hanya bisa diisi ekstensi: Pinpoint.
  const pinpoint = classifyJobChannel({ platform_source: 'other', external_url: 'https://acme.pinpointhq.com/en/postings/6fc547ee-7139-41eb-92c8-add28d89e8c5' })
  assert.equal(pinpoint.channel, 'external_web')  // Cek: pinpoint.channel sama dengan 'external_web'
  assert.equal(pinpoint.extensionSupported, true)  // Cek: pinpoint.extensionSupported sama dengan true
  assert.equal(routesToExtension(pinpoint), true)  // Cek: routesToExtension(pinpoint) sama dengan true
})
