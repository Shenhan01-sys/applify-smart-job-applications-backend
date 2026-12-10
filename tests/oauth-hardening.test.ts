// Tes pengerasan keamanan untuk OAuth Gmail: api/routes/oauth.ts dan services/token-crypto.ts (state bertanda tangan, cookie nonce, penyimpanan token terenkripsi, status koneksi).
// Jenis: integrasi ringan (Fastify app.inject) dengan database palsu dan fetch ke Google dipalsukan; tanpa jaringan. Kunci enkripsi uji dipasang sementara. Jalankan: npx tsx --test tests/oauth-hardening.test.ts
// Konsep: alur OAuth rawan pemalsuan. Maka tiket awal berumur pendek, state ditandatangani, cookie HttpOnly hanya berisi hash nonce, dan callback menolak state/cookie yang tidak cocok sebelum menukar kode ke Google. Token disimpan terenkripsi dan tidak pernah dikirim balik.
// Padanan Laravel: feature test Socialite (redirect + callback) dengan Http::fake() untuk Google, cookie terenkripsi, dan Crypt untuk token tersimpan.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import crypto from 'node:crypto'  // pembuat nilai acak (crypto)
import Fastify from 'fastify'  // Fastify untuk tes rute
// Alat enkripsi dan penandatangan state:
import { decrypt as decryptForTest, encrypt as encryptForTest, hashOAuthNonce, signState, timingSafeStringEqual, verifyState } from '../services/token-crypto.js'
// Rute OAuth, nama cookie nonce, dan daftar scope Google:
import { OAUTH_NONCE_COOKIE, SCOPES, oauthRoutes } from '../api/routes/oauth.js'
import { makeExtensionTestDb } from './extension-test-db.js'  // database palsu untuk tes ekstensi

const ORIG_SESSION_KEY = process.env.SESSION_ENCRYPTION_KEY  // simpan kunci enkripsi asli

// Pembantu: jalankan fungsi dengan kunci enkripsi uji lalu pulihkan env asli.
function withEncryptionKey<T>(fn: () => Promise<T>): Promise<T> {
  process.env.SESSION_ENCRYPTION_KEY = 'oauth-hardening-test-encryption-key-32bytes'  // pasang kunci uji
  return fn().finally(() => {  // jalankan fungsi, pulihkan di finally
    if (ORIG_SESSION_KEY === undefined) delete process.env.SESSION_ENCRYPTION_KEY  // hapus bila dulu tidak ada
    else process.env.SESSION_ENCRYPTION_KEY = ORIG_SESSION_KEY  // kembalikan nilai lama
  })
}

// Pembantu: ambil pasangan nama=nilai dari header Set-Cookie untuk dipakai sebagai header Cookie.
function cookiePairFromSetCookie(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie  // header bisa berupa larik
  assert.ok(raw, 'Set-Cookie header wajib ada')  // header wajib ada
  return raw.split(';')[0]  // potong atribut setelah titik koma
}

// Perilaku: timingSafeStringEqual dan verifyState menolak tanda tangan salah, bentuk salah, dan state kedaluwarsa.
test('token-crypto: timingSafeStringEqual dan verifyState menolak signature palsu, panjang beda, dot ganda, atau kedaluwarsa', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    assert.equal(timingSafeStringEqual('abc', 'abc'), true)  // sama: true
    assert.equal(timingSafeStringEqual('abc', 'abd'), false)  // beda: false
    assert.equal(timingSafeStringEqual('abc', 'abcd'), false)  // beda panjang: false
    assert.equal(timingSafeStringEqual('abc', 123 as any), false)  // bukan teks: false

    const token = signState({ uid: 'u1', nonce: 'n1', exp: Date.now() + 60_000 })  // state bertanda tangan sah
    assert.equal(verifyState(token).uid, 'u1')  // state terbaca dengan uid benar

    assert.throws(() => verifyState(token + '.extra'), /malformed/)  // bentuk rusak ditolak
    const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa')  // tanda tangan dirusak
    assert.throws(() => verifyState(tampered), /invalid state signature/)  // ditolak sebagai tanda tangan tidak sah
    assert.throws(() => verifyState('a.b'), /invalid state signature/)  // potongan palsu ditolak

    const expiredExp = signState({ uid: 'u1', exp: Date.now() - 1 })  // state kedaluwarsa menurut exp
    assert.throws(() => verifyState(expiredExp), /expired/)  // ditolak kedaluwarsa

    const expiredIat = signState({ uid: 'u1', iat: Date.now() - 700_000 })  // state terlalu tua menurut iat
    assert.throws(() => verifyState(expiredIat, 600), /expired/)  // ditolak kedaluwarsa
  })
})

// Perilaku: alur Gmail: cookie HttpOnly hanya menyimpan hash nonce, SameSite=Lax; callback menolak state tiruan, tiket, dan cookie tak cocok; sukses menukar kode sekali.
test('OAuth Gmail: cookie HttpOnly hanya menyimpan hash nonce, SameSite=Lax same-site, dan memblokir callback tanpa/beda cookie', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const store = makeExtensionTestDb({ platform_sessions: [] })  // database palsu
    const dbWithUpsert = {  // tambahkan upsert ke tabel sesi platform
      ...store.db,
      from(table: string) {  // tiruan from
        if (table !== 'platform_sessions') return store.db.from(table)  // tabel lain apa adanya
        return {  // tabel sesi platform
          ...store.db.from(table),  // salin metode asli
          async upsert(row: Record<string, any>) {  // upsert palsu
            const list = store.tables.platform_sessions  // daftar baris
            const idx = list.findIndex((r) => r.user_id === row.user_id && r.platform === row.platform)  // cari baris yang sama
            if (idx >= 0) list[idx] = { ...list[idx], ...row }  // perbarui bila ada
            else list.push(row)  // tambah bila belum
            return { error: null }  // sukses
          },
        }
      },
    }
    let googleExchangeCalls = 0  // penghitung penukaran kode ke Google
    const fakeFetch: typeof fetch = (async (url: any) => {  // fetch palsu ke Google
      if (!String(url).includes('/oauth2/v2/userinfo')) googleExchangeCalls++  // hitung bila bukan permintaan userinfo
      return new Response(JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: SCOPES }), { status: 200 })  // balasan token palsu
    }) as typeof fetch

    const app = Fastify()  // aplikasi
    await app.register(oauthRoutes, {  // daftarkan rute OAuth
      prefix: '/api/oauth',  // awalan rute
      db: dbWithUpsert,  // database dengan upsert
      resolveUserId: async (req, reply) => {  // pengenal pengguna dari token Bearer
        if (req.headers.authorization === 'Bearer valid-victim') return 'victim-uid'  // korban
        if (req.headers.authorization === 'Bearer valid-attacker') return 'attacker-uid'  // penyerang
        reply.status(401).send({ error: 'Unauthorized' })  // selain itu 401
        return null  // tanpa pengguna
      },
      fetchImpl: fakeFetch,  // fetch palsu
      notify: async () => {},  // notifikasi dimatikan
      env: {  // env produksi uji
        NODE_ENV: 'production',  // lingkungan produksi
        FRONTEND_URL: 'https://app.applify.id',  // alamat frontend
        GOOGLE_CLIENT_ID: 'gid-test',  // id klien Google uji
        GOOGLE_CLIENT_SECRET: 'gsec-test',  // rahasia klien uji
        GOOGLE_REDIRECT_URI: 'https://api.applify.id/api/oauth/google/callback',  // alamat callback uji
      },
    })

    // Alur dua langkah: init (fetch, JWT) hanya menerbitkan tiket; navigasi GET /google/start memasang cookie first-party.
    const startFlow = async (headers: Record<string, string>) => {
      const init = await app.inject({ method: 'POST', url: '/api/oauth/google/init', headers })  // minta tiket mulai OAuth
      assert.equal(init.statusCode, 200)  // 200 OK
      assert.equal(init.headers['set-cookie'], undefined, 'init (fetch lintas situs) tidak lagi memasang cookie')  // init tidak menaruh cookie
      const startUrl = new URL(init.json().url)  // alamat mulai
      assert.equal(startUrl.origin, 'https://api.applify.id', 'tiket diarahkan ke host callback')  // tiket mengarah ke API sendiri
      assert.equal(startUrl.pathname, '/api/oauth/google/start')  // jalur mulai
      // Navigasi tingkat atas: tanpa header Origin.
      const start = await app.inject({ method: 'GET', url: startUrl.pathname + startUrl.search, headers: { host: startUrl.host } })
      return { init, start, startUrl }  // kembalikan hasil alur
    }

    // 1. Init + start menerbitkan cookie HttpOnly, SameSite=Lax, Secure, Path sempit, lalu 302 ke Google.
    const victimFlow = await startFlow({ authorization: 'Bearer valid-victim', origin: 'https://app.applify.id', host: 'api.applify.id' })
    assert.equal(victimFlow.start.statusCode, 302)  // mulai OAuth: 302 ke Google
    const initVictim = { json: () => ({ url: String(victimFlow.start.headers.location) }) }  // bentuk balasan seperti init
    assert.match(initVictim.json().url, /^https:\/\/accounts\.google\.com\//)  // mengarah ke halaman persetujuan Google
    const setCookieHeader = String(victimFlow.start.headers['set-cookie'])  // header Set-Cookie
    assert.match(setCookieHeader, /HttpOnly/)  // HttpOnly
    assert.match(setCookieHeader, /SameSite=Lax/)  // SameSite Lax
    assert.match(setCookieHeader, /Secure/)  // Secure
    assert.match(setCookieHeader, /Path=\/api\/oauth\/google\/callback/)  // hanya dikirim ke jalur callback
    assert.match(setCookieHeader, /Max-Age=600/)  // berlaku 10 menit

    const authUrl = new URL(initVictim.json().url)  // URL persetujuan
    const state = authUrl.searchParams.get('state')!  // state yang dikirim ke Google
    const decoded = verifyState<{ uid: string; nonce: string }>(state)  // isi state
    const rawCookieValue = setCookieHeader.split(';')[0].split('=')[1]  // nilai cookie
    assert.notEqual(rawCookieValue, decoded.nonce, 'cookie tidak boleh menyimpan nonce mentah')  // cookie bukan nonce asli
    assert.equal(rawCookieValue, hashOAuthNonce(decoded.nonce))  // cookie = hash nonce

    // 2. Serangan login-CSRF: penyerang memberi link bertanda tangan miliknya ke korban -> korban tidak punya cookie yang cocok -> ditolak (kembali ke Pengaturan dengan reason=session_mismatch) + cookie dihapus.
    const attackerFlow = await startFlow({ authorization: 'Bearer valid-attacker', host: 'api.applify.id' })
    const attackerState = new URL(String(attackerFlow.start.headers.location)).searchParams.get('state')!  // state milik penyerang

    // 2b. Tiket sekali pakai; tiket bukan state OAuth dan state OAuth bukan tiket.
    const replay = await app.inject({ method: 'GET', url: victimFlow.startUrl.pathname + victimFlow.startUrl.search })
    assert.equal(replay.statusCode, 302)  // dipakai ulang: ditolak
    assert.match(String(replay.headers.location), /gmail=error&reason=invalid_state/)  // alasan state tidak sah
    const stateAsTicket = await app.inject({ method: 'GET', url: `/api/oauth/google/start?ticket=${encodeURIComponent(attackerState)}` })  // tiket dipakai sebagai state
    assert.match(String(stateAsTicket.headers.location), /reason=invalid_state/)  // state tidak sah
    const freshTicket = new URL((await app.inject({ method: 'POST', url: '/api/oauth/google/init', headers: { authorization: 'Bearer valid-victim' } })).json().url).searchParams.get('ticket')!  // tiket baru
    const ticketAsState = await app.inject({  // tiket dipakai sebagai state
      method: 'GET',  // metode GET
      url: `/api/oauth/google/callback?code=c1&state=${encodeURIComponent(freshTicket)}`,  // alamat callback
      headers: { cookie: cookiePairFromSetCookie(setCookieHeader) },  // cookie korban
    })
    assert.match(String(ticketAsState.headers.location), /reason=invalid_state/)  // state tidak sah
    assert.equal(googleExchangeCalls, 0)  // tidak ada penukaran ke Google
    const noTicket = await app.inject({ method: 'GET', url: '/api/oauth/google/start' })  // tanpa tiket
    assert.match(String(noTicket.headers.location), /reason=invalid_state/)  // state tidak sah

    const noCookieRes = await app.inject({  // tanpa cookie
      method: 'GET',
      url: `/api/oauth/google/callback?code=c1&state=${encodeURIComponent(attackerState)}`,  // alamat callback
    })
    assert.equal(noCookieRes.statusCode, 302)  // dialihkan
    assert.equal(noCookieRes.headers.location, 'https://app.applify.id/settings?gmail=error&reason=session_mismatch')  // halaman pengaturan dengan galat
    assert.match(String(noCookieRes.headers['set-cookie']), /Max-Age=0/)  // cookie dihapus
    assert.equal(googleExchangeCalls, 0)  // tidak ada penukaran

    const mismatchRes = await app.inject({  // cookie milik alur lain
      method: 'GET',
      url: `/api/oauth/google/callback?code=c1&state=${encodeURIComponent(attackerState)}`,  // alamat callback
      headers: { cookie: cookiePairFromSetCookie(setCookieHeader) },  // cookie tidak cocok
    })
    assert.equal(mismatchRes.statusCode, 302)  // dialihkan
    assert.equal(mismatchRes.headers.location, 'https://app.applify.id/settings?gmail=error&reason=session_mismatch')  // halaman pengaturan dengan galat
    assert.match(String(mismatchRes.headers['set-cookie']), /Max-Age=0/)  // cookie dihapus
    assert.equal(googleExchangeCalls, 0)  // tidak ada penukaran
    assert.equal(store.tables.platform_sessions.length, 0)  // tidak ada sesi tersimpan

    // 3. Callback error query param tetap menghapus cookie.
    const deniedRes = await app.inject({
      method: 'GET',  // pengguna menolak izin di Google
      url: '/api/oauth/google/callback?error=access_denied',  // alamat callback dengan error
      headers: { cookie: cookiePairFromSetCookie(setCookieHeader) },  // cookie sah
    })
    assert.equal(deniedRes.statusCode, 302)  // dialihkan
    assert.match(String(deniedRes.headers['set-cookie']), /Max-Age=0/)  // cookie dihapus

    // 4. Callback sah dengan cookie milik korban berhasil, menyimpan token ke victim-uid, dan menghapus cookie.
    const okRes = await app.inject({
      method: 'GET',  // callback sah
      url: `/api/oauth/google/callback?code=c-ok&state=${encodeURIComponent(state)}`,  // kode dan state benar
      headers: { cookie: cookiePairFromSetCookie(setCookieHeader) },  // cookie sah
    })
    assert.equal(okRes.statusCode, 302)  // dialihkan
    assert.equal(okRes.headers.location, 'https://app.applify.id/settings?gmail=connected')  // halaman pengaturan sukses
    assert.match(String(okRes.headers['set-cookie']), /Max-Age=0/)  // cookie dihapus
    assert.match(String(okRes.headers['set-cookie']), new RegExp(`^${OAUTH_NONCE_COOKIE}=;`))  // nama cookie nonce
    assert.equal(googleExchangeCalls, 1)  // satu penukaran
    assert.equal(store.tables.platform_sessions[0].user_id, 'victim-uid')  // sesi tersimpan untuk korban

    // 5. Lintas situs (*.vercel.app -> backend): init tidak memasang cookie; start (navigasi first-party) memasang
    //    cookie SameSite=Lax, yang tidak dibuang Brave/Safari/Chrome tanpa cookie pihak ketiga.
    const crossFlow = await startFlow({ authorization: 'Bearer valid-victim', origin: 'https://applify-web.vercel.app', host: 'applify-api.up.railway.app' })
    const crossCookie = String(crossFlow.start.headers['set-cookie'])  // cookie alur lintas pengguna
    assert.match(crossCookie, /SameSite=Lax/)  // SameSite Lax
    assert.match(crossCookie, /Secure/)  // Secure
    assert.match(crossCookie, /HttpOnly/)  // HttpOnly
    assert.match(crossCookie, /Path=\/api\/oauth\/google\/callback/)  // jalur callback

    // Sanity hash helper matches SHA-256 hex
    assert.equal(hashOAuthNonce('abc'), crypto.createHash('sha256').update('abc').digest('hex'))
    await app.close()  // tutup aplikasi
  })
})

// ---- Kegagalan callback kembali ke Pengaturan, bukan JSON mentah; status memberi tahu perlu sambung ulang -------------

// Env uji bersama untuk aplikasi OAuth.
const OAUTH_ENV = {
  NODE_ENV: 'production',  // produksi
  FRONTEND_URL: 'https://app.applify.id',  // alamat frontend
  GOOGLE_CLIENT_ID: 'gid-test',  // id klien
  GOOGLE_CLIENT_SECRET: 'gsec-test',  // rahasia klien
  GOOGLE_REDIRECT_URI: 'https://api.applify.id/api/oauth/google/callback',  // alamat callback
}

// Pembantu: bangun aplikasi OAuth dengan database, fetch, dan env yang bisa disuntik.
async function buildOAuthApp(opts: { db?: any; fetchImpl?: typeof fetch; env?: Record<string, string | undefined> } = {}) {
  const app = Fastify()  // aplikasi
  await app.register(oauthRoutes, {  // daftarkan rute OAuth
    prefix: '/api/oauth',  // awalan
    db: opts.db ?? makeExtensionTestDb({ platform_sessions: [] }).db,  // database palsu
    resolveUserId: async (req, reply) => {  // pengenal pengguna dari token Bearer
      if (req.headers.authorization === 'Bearer valid') return 'user-1'  // token valid: user-1
      reply.status(401).send({ error: 'Unauthorized' })  // selain itu 401
      return null  // tanpa pengguna
    },
    fetchImpl: opts.fetchImpl ?? ((async () => new Response('{}', { status: 400 })) as typeof fetch),  // fetch palsu bawaan
    notify: async () => {},  // notifikasi dimatikan
    env: opts.env ?? OAUTH_ENV,  // env
  })
  return app  // kembalikan aplikasi
}

// Perilaku: callback: parameter hilang, state rusak, kedaluwarsa, tanpa nonce, atau server belum dikonfigurasi, semuanya dialihkan dengan alasan dan cookie dihapus.
test('OAuth callback: parameter hilang, state rusak, atau server belum dikonfigurasi: redirect ke Pengaturan dengan kode alasan, tanpa teks galat', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const app = await buildOAuthApp()  // aplikasi
    const go = (query: string) => app.inject({ method: 'GET', url: `/api/oauth/google/callback${query}` })  // pembantu: panggil callback dengan query
    const loc = (res: any) => String(res.headers.location)  // pembantu: ambil lokasi pengalihan

    const noParams = await go('')  // tanpa parameter
    assert.equal(noParams.statusCode, 302)  // 302
    assert.equal(loc(noParams), 'https://app.applify.id/settings?gmail=error&reason=missing_params')  // alasan parameter hilang
    assert.match(String(noParams.headers['set-cookie']), /Max-Age=0/)  // cookie dihapus

    const noState = await go('?code=abc')  // tanpa state
    assert.equal(loc(noState), 'https://app.applify.id/settings?gmail=error&reason=missing_params')  // alasan parameter hilang

    const garbage = await go('?code=abc&state=bukan.state.valid')  // state sampah
    assert.equal(garbage.statusCode, 302)  // 302
    assert.equal(loc(garbage), 'https://app.applify.id/settings?gmail=error&reason=invalid_state')  // alasan state tidak sah
    assert.equal(garbage.body.includes('signature'), false)  // detail tanda tangan tidak bocor

    const expired = signState({ uid: 'user-1', nonce: 'n', exp: Date.now() - 1000 })  // state kedaluwarsa
    const expiredRes = await go(`?code=abc&state=${encodeURIComponent(expired)}`)  // panggil
    assert.equal(loc(expiredRes), 'https://app.applify.id/settings?gmail=error&reason=invalid_state')  // alasan state tidak sah

    const noNonce = signState({ uid: 'user-1', exp: Date.now() + 60_000 })  // state tanpa nonce
    const noNonceRes = await go(`?code=abc&state=${encodeURIComponent(noNonce)}`)  // panggil
    assert.equal(loc(noNonceRes), 'https://app.applify.id/settings?gmail=error&reason=invalid_state')  // alasan state tidak sah

    const unconfigured = await buildOAuthApp({ env: { ...OAUTH_ENV, GOOGLE_CLIENT_SECRET: '' } })  // server tanpa konfigurasi Google
    const unconfiguredRes = await unconfigured.inject({ method: 'GET', url: '/api/oauth/google/callback?code=abc&state=x' })  // panggil
    assert.equal(loc(unconfiguredRes), 'https://app.applify.id/settings?gmail=error&reason=not_configured')  // alasan belum dikonfigurasi
    await app.close()  // tutup aplikasi
    await unconfigured.close()  // tutup aplikasi
  })
})

// Perilaku: callback: penukaran kode gagal (HTTP 400 atau jaringan putus) dialihkan dengan galat dan tidak menyimpan sesi.
test('OAuth callback: penukaran kode gagal (HTTP 400 atau jaringan putus) kembali dengan reason=token_exchange dan tidak menyimpan token', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    for (const fetchImpl of [  // dua jenis kegagalan
      (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch,  // Google menolak kode
      (async () => {  // jaringan putus
        throw new TypeError('fetch failed')
      }) as typeof fetch,
    ]) {  // tiap kegagalan
      const store = makeExtensionTestDb({ platform_sessions: [] })  // database palsu
      const app = await buildOAuthApp({ db: store.db, fetchImpl })  // aplikasi
      const init = await app.inject({ method: 'POST', url: '/api/oauth/google/init', headers: { authorization: 'Bearer valid', host: 'api.applify.id' } })  // minta tiket
      const startUrl = new URL(init.json().url)  // alamat mulai
      const start = await app.inject({ method: 'GET', url: startUrl.pathname + startUrl.search })  // mulai
      const state = new URL(String(start.headers.location)).searchParams.get('state')!  // state
      const res = await app.inject({  // callback
        method: 'GET',
        url: `/api/oauth/google/callback?code=c1&state=${encodeURIComponent(state)}`,
        headers: { cookie: cookiePairFromSetCookie(start.headers['set-cookie']) },  // cookie sah
      })
      assert.equal(res.statusCode, 302)  // 302
      assert.equal(res.headers.location, 'https://app.applify.id/settings?gmail=error&reason=token_exchange')  // halaman pengaturan dengan galat
      assert.equal(store.tables.platform_sessions.length, 0)  // tidak ada sesi tersimpan
      await app.close()  // tutup aplikasi
    }
  })
})

// Perilaku: status: token yang refresh-nya ditolak (invalid_grant) dilaporkan perlu sambung ulang tanpa membocorkan isi token.
test('OAuth status: token yang refresh-nya ditolak (invalid_grant) melapor connected:false, needs_reconnect:true; tanpa blob terenkripsi', async () => {
  const future = new Date(Date.now() + 3600_000).toISOString()  // waktu depan
  const store = makeExtensionTestDb({  // database palsu
    platform_sessions: [  // sesi gmail dengan tanda refresh gagal
      { id: 's1', user_id: 'user-1', platform: 'gmail', is_active: true, expires_at: future, session_data: { encrypted: 'BLOB-RAHASIA', refresh_failed: 'invalid_grant' } },
    ],
  })
  const app = await buildOAuthApp({ db: store.db })  // aplikasi
  const res = await app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // minta status
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.deepEqual(res.json(), { gmail: false, connected: false, needs_reconnect: true, email: null })  // tidak tersambung, perlu sambung ulang
  assert.equal(res.body.includes('BLOB-RAHASIA'), false)  // isi token tidak bocor

  // Tersambung normal, tanpa penanda.
  store.tables.platform_sessions[0].session_data = { encrypted: 'BLOB-RAHASIA' }
  const ok = await app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // sesi sehat
  assert.deepEqual(ok.json(), { gmail: true, connected: true, needs_reconnect: false, email: null })  // tersambung

  // Belum pernah tersambung.
  store.tables.platform_sessions.length = 0
  const none = await app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // tanpa sesi
  assert.deepEqual(none.json(), { gmail: false, connected: false, needs_reconnect: false, email: null })  // tidak tersambung
  await app.close()  // tutup aplikasi
})

// ---- Temuan #7: status Gmail jujur untuk is_active=false dan refresh_token kosong ------------------------------------

// Pembantu: bungkus bidang token jadi blob terenkripsi seperti yang disimpan di database.
function blobOf(fields: Record<string, unknown>): string {
  return encryptForTest(JSON.stringify(fields))  // enkripsi JSON
}

// Perilaku: sesi tidak aktif tidak dilaporkan tersambung; perlu sambung ulang.
test('OAuth status (#7): is_active=false TIDAK dilaporkan tersambung; needs_reconnect:true', async () => {
  const future = new Date(Date.now() + 3600_000).toISOString()  // waktu depan
  const store = makeExtensionTestDb({  // database palsu
    platform_sessions: [{ id: 's1', user_id: 'user-1', platform: 'gmail', is_active: false, expires_at: future, session_data: { encrypted: 'BLOB' } }],  // sesi nonaktif
  })
  const app = await buildOAuthApp({ db: store.db })  // aplikasi
  const res = await app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // minta status
  assert.deepEqual(res.json(), { gmail: false, connected: false, needs_reconnect: true, email: null })  // tidak tersambung
  await app.close()  // tutup aplikasi
})

// Perilaku: access token kedaluwarsa tanpa refresh_token dilaporkan tidak tersambung; dengan refresh_token tetap tersambung.
test('OAuth status (#7): access token kedaluwarsa tanpa refresh_token -> needs_reconnect; dengan refresh_token -> tersambung', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const past = new Date(Date.now() - 3600_000).toISOString()  // waktu lampau
    const store = makeExtensionTestDb({  // database palsu
      platform_sessions: [{ id: 's1', user_id: 'user-1', platform: 'gmail', is_active: true, expires_at: past, session_data: { encrypted: blobOf({ access_token: 'at' }) } }],
    })
    const app = await buildOAuthApp({ db: store.db })  // aplikasi
    const get = () => app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // pembantu: minta status
    assert.deepEqual((await get()).json(), { gmail: false, connected: false, needs_reconnect: true, email: null })  // tanpa refresh_token: tidak tersambung
    store.tables.platform_sessions[0].session_data = { encrypted: blobOf({ access_token: 'at', refresh_token: 'rt' }) }  // tambahkan refresh_token
    assert.deepEqual((await get()).json(), { gmail: true, connected: true, needs_reconnect: false, email: null })  // sekarang tersambung
    // invalid_grant tetap needs_reconnect
    store.tables.platform_sessions[0].session_data = { encrypted: blobOf({ refresh_token: 'rt' }), refresh_failed: 'invalid_grant' }
    assert.deepEqual((await get()).json(), { gmail: false, connected: false, needs_reconnect: true, email: null })  // hasil akhir
    await app.close()  // tutup aplikasi
  })
})

// Pembantu: jalankan alur callback penuh dengan isi token Google tertentu dan sesi lama opsional; kembalikan balasan dan baris tersimpan.
async function runCallback(opts: { tokenBody: Record<string, unknown>; existing?: Record<string, unknown> }) {
  const store = makeExtensionTestDb({ platform_sessions: [] })  // database palsu
  if (opts.existing) {  // bila ada sesi lama
    store.tables.platform_sessions.push({ id: 's0', user_id: 'user-1', platform: 'gmail', is_active: true, expires_at: new Date(Date.now() + 1000).toISOString(), session_data: { encrypted: blobOf(opts.existing) } })  // tambahkan sesi lama
  }
  const db = {  // database dengan upsert
    ...store.db,  // salin database
    from(table: string) {  // tiruan from
      if (table !== 'platform_sessions') return store.db.from(table)  // tabel lain apa adanya
      const q = store.db.from(table)  // tabel sesi
      return Object.assign(Object.create(q), {  // salin dengan upsert
        async upsert(row: Record<string, any>) {  // upsert palsu
          const list = store.tables.platform_sessions  // daftar baris
          const idx = list.findIndex((r) => r.user_id === row.user_id && r.platform === row.platform)  // cari baris sama
          if (idx >= 0) list[idx] = { ...list[idx], ...row }  // perbarui
          else list.push({ id: `s${list.length}`, ...row })  // atau tambah
          return { error: null }  // sukses
        },
      })
    },
  }
  const app = await buildOAuthApp({  // aplikasi dengan fetch yang membalas token
    db,  // database
    fetchImpl: (async () => new Response(JSON.stringify({ access_token: 'at-new', expires_in: 3600, scope: SCOPES, ...opts.tokenBody }), { status: 200 })) as typeof fetch,  // balasan token
  })
  const start = await app.inject({ method: 'GET', url: '/api/oauth/google', headers: { authorization: 'Bearer valid' } })  // mulai OAuth
  const state = new URL(String(start.headers.location)).searchParams.get('state')!  // state
  const cookie = cookiePairFromSetCookie(start.headers['set-cookie'])  // cookie
  const res = await app.inject({ method: 'GET', url: `/api/oauth/google/callback?code=abc&state=${encodeURIComponent(state)}`, headers: { cookie } })  // callback
  await app.close()  // tutup aplikasi
  return { res, row: store.tables.platform_sessions[0] }  // kembalikan hasil
}

// Perilaku: tanpa refresh_token dari Google dan tanpa yang lama, sesi dinonaktifkan dan ditandai.
test('OAuth callback (#7): tanpa refresh_token dari Google dan tanpa yang lama -> tidak aktif, redirect no_refresh_token', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const { res, row } = await runCallback({ tokenBody: {} })  // jalankan callback
    assert.match(String(res.headers.location), /gmail=error&reason=no_refresh_token/)  // alasan tanpa refresh token
    assert.equal(row.is_active, false)  // sesi nonaktif
    assert.equal(row.session_data.refresh_failed, 'missing_refresh_token')  // tanda gagal refresh
  })
})

// Perilaku: tanpa refresh_token baru tetapi ada yang lama, yang lama dipertahankan.
test('OAuth callback (#7): tanpa refresh_token baru tetapi ada yang lama -> refresh_token lama dipertahankan, tetap aktif', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const { res, row } = await runCallback({ tokenBody: {}, existing: { access_token: 'old', refresh_token: 'rt-old' } })  // dengan sesi lama
    assert.match(String(res.headers.location), /gmail=connected/)  // tersambung
    assert.equal(row.is_active, true)  // sesi aktif
    assert.equal(row.session_data.refresh_failed, undefined)  // tanpa tanda gagal
    const parsed = JSON.parse(decryptForTest(row.session_data.encrypted))  // urai blob
    assert.equal(parsed.refresh_token, 'rt-old')  // refresh_token lama
    assert.equal(parsed.access_token, 'at-new')  // access_token baru
  })
})

// Perilaku: refresh_token baru dari Google dipakai.
test('OAuth callback (#7): refresh_token baru dari Google dipakai', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const { res, row } = await runCallback({ tokenBody: { refresh_token: 'rt-new' }, existing: { refresh_token: 'rt-old' } })  // token berisi refresh_token baru
    assert.match(String(res.headers.location), /gmail=connected/)  // tersambung
    assert.equal(JSON.parse(decryptForTest(row.session_data.encrypted)).refresh_token, 'rt-new')  // refresh_token baru tersimpan
  })
})

// ---- GAP-10: alamat Gmail pengirim (userinfo.email) ------------------------------------------------------------------

// Pembantu: alur callback dengan userinfo Google yang bisa diatur dan scope token yang bisa diatur.
async function runCallbackWithFetch(opts: {
  userinfo: () => Response | Promise<Response>  // balasan userinfo
  existingSessionData?: Record<string, unknown>  // sesi lama opsional
  tokenScope?: string | null  // scope token opsional
}) {
  const store = makeExtensionTestDb({ platform_sessions: [] })  // database palsu
  if (opts.existingSessionData) {  // bila ada sesi lama
    store.tables.platform_sessions.push({ id: 's0', user_id: 'user-1', platform: 'gmail', is_active: true, expires_at: new Date(Date.now() + 1000).toISOString(), session_data: opts.existingSessionData })  // tambahkan sesi lama
  }
  const db = {  // database dengan upsert
    ...store.db,  // salin
    from(table: string) {  // tiruan from
      if (table !== 'platform_sessions') return store.db.from(table)  // tabel lain apa adanya
      const q = store.db.from(table)  // tabel sesi
      return Object.assign(Object.create(q), {  // salin
        async upsert(row: Record<string, any>) {  // upsert palsu
          const list = store.tables.platform_sessions  // daftar baris
          const idx = list.findIndex((r) => r.user_id === row.user_id && r.platform === row.platform)  // cari baris sama
          if (idx >= 0) list[idx] = { ...list[idx], ...row }  // perbarui
          else list.push({ id: `s${list.length}`, ...row })  // atau tambah
          return { error: null }  // sukses
        },
      })
    },
  }
  const calls: string[] = []  // catatan alamat yang dipanggil
  const tokenPayload: Record<string, unknown> = { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 }  // isi token Google palsu
  if (opts.tokenScope !== null) tokenPayload.scope = opts.tokenScope ?? SCOPES  // scope bawaan bila tidak null
  const app = await buildOAuthApp({  // aplikasi
    db,  // database
    fetchImpl: (async (url: any) => {  // fetch palsu
      calls.push(String(url))  // catat alamat
      if (String(url).includes('/oauth2/v2/userinfo')) return opts.userinfo()  // userinfo dijawab fungsi uji
      return new Response(JSON.stringify(tokenPayload), { status: 200 })  // token dijawab tetap
    }) as typeof fetch,
  })
  const start = await app.inject({ method: 'GET', url: '/api/oauth/google', headers: { authorization: 'Bearer valid' } })  // mulai OAuth
  const state = new URL(String(start.headers.location)).searchParams.get('state')!  // state
  const cookie = cookiePairFromSetCookie(start.headers['set-cookie'])  // cookie
  const res = await app.inject({ method: 'GET', url: `/api/oauth/google/callback?code=abc&state=${encodeURIComponent(state)}`, headers: { cookie } })  // callback
  const status = await app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // minta status
  await app.close()  // tutup aplikasi
  return { res, row: store.tables.platform_sessions[0], calls, status }  // kembalikan hasil
}

// Perilaku: SCOPES mencakup gmail.send dan userinfo.email.
test('OAuth GAP-10: SCOPES mencakup gmail.send dan userinfo.email', () => {
  const scopes = SCOPES.split(' ')  // pecah scope
  assert.ok(scopes.includes('https://www.googleapis.com/auth/gmail.send'))  // izin kirim email
  assert.ok(scopes.includes('https://www.googleapis.com/auth/userinfo.email'))  // izin email profil
})

// Perilaku: callback mengambil userinfo, menyimpan gmail_email (huruf kecil dan dirapikan), dan status menampilkannya tanpa membocorkan token.
test('OAuth GAP-10: callback mengambil userinfo, menyimpan gmail_email (lowercase) dan /status mengembalikannya', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const { res, row, calls, status } = await runCallbackWithFetch({  // userinfo berisi email berspasi dan huruf besar
      userinfo: () => new Response(JSON.stringify({ email: '  Pelamar@Gmail.COM ' }), { status: 200 }),
    })
    assert.match(String(res.headers.location), /gmail=connected/)  // tersambung
    assert.ok(calls.some((u) => u.includes('/oauth2/v2/userinfo')))  // userinfo dipanggil
    assert.equal(row.session_data.gmail_email, 'pelamar@gmail.com')  // email dirapikan
    assert.deepEqual(status.json(), { gmail: true, connected: true, needs_reconnect: false, email: 'pelamar@gmail.com' })  // status berisi email
    assert.equal(status.body.includes(row.session_data.encrypted), false)  // blob terenkripsi tidak bocor
  })
})

// Perilaku: userinfo gagal (HTTP 500 atau jaringan putus) tetap tersambung, dengan email null.
test('OAuth GAP-10: userinfo gagal (HTTP 500 atau jaringan putus) tetap tersambung, gmail_email null', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    for (const userinfo of [  // dua jenis kegagalan
      () => new Response('{}', { status: 500 }),  // HTTP 500
      () => { throw new Error('network down') },  // jaringan putus
    ]) {
      const { res, row, status } = await runCallbackWithFetch({ userinfo })  // jalankan
      assert.match(String(res.headers.location), /gmail=connected/)  // tersambung
      assert.equal(row.is_active, true)  // sesi aktif
      assert.equal(row.session_data.gmail_email, null)  // email null
      assert.deepEqual(status.json(), { gmail: true, connected: true, needs_reconnect: false, email: null })  // status
    }
  })
})

// Perilaku: gmail_email lama tidak diwarisi bila callback gagal mengambil email baru.
test('OAuth GAP-10: gmail_email lama TIDAK diwarisi bila callback gagal membaca userinfo (cegah alamat pengirim salah saat ganti akun)', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const { row, status } = await runCallbackWithFetch({  // jalankan
      userinfo: () => new Response('{}', { status: 500 }),  // userinfo gagal
      existingSessionData: { encrypted: 'old', gmail_email: 'lama@gmail.com' },  // sesi lama punya email
    })
    assert.equal(row.session_data.gmail_email, null)  // email dikosongkan
    assert.equal(status.json().email, null)  // status email null
  })
})

// Perilaku: /status memberi email null untuk sesi lama tanpa gmail_email, dan tidak tersambung bila blob hilang.
test('OAuth GAP-10: /status email null untuk sesi lama tanpa gmail_email dan saat needs_reconnect', async () => {
  const future = new Date(Date.now() + 3600_000).toISOString()  // waktu depan
  const store = makeExtensionTestDb({  // database palsu
    platform_sessions: [{ id: 's1', user_id: 'user-1', platform: 'gmail', is_active: true, expires_at: future, session_data: { encrypted: 'BLOB' } }],  // sesi lama
  })
  const app = await buildOAuthApp({ db: store.db })  // aplikasi
  const get = () => app.inject({ method: 'GET', url: '/api/oauth/status', headers: { authorization: 'Bearer valid' } })  // pembantu: minta status
  assert.deepEqual((await get()).json(), { gmail: true, connected: true, needs_reconnect: false, email: null })  // tersambung, email null
  store.tables.platform_sessions[0].session_data = { encrypted: 'BLOB', gmail_email: 'a@gmail.com', refresh_failed: 'invalid_grant' }  // blob diganti
  assert.deepEqual((await get()).json(), { gmail: false, connected: false, needs_reconnect: true, email: null })  // hasil
  await app.close()  // tutup aplikasi
})

// Perilaku: bila scope token tidak memuat gmail.send, sesi ditolak tanpa disimpan.
test('OAuth review GAP-10: bila tokens.scope tidak memuat gmail.send, tolak dengan scope_denied tanpa menyimpan sesi aktif', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    for (const tokenScope of ['https://www.googleapis.com/auth/userinfo.email', '', null] as const) {  // scope tanpa gmail.send
      const { res, row, calls, status } = await runCallbackWithFetch({  // jalankan
        tokenScope,  // scope uji
        userinfo: () => new Response(JSON.stringify({ email: 'pelamar@gmail.com' }), { status: 200 }),  // userinfo
      })
      assert.equal(res.statusCode, 302)  // 302
      assert.equal(res.headers.location, 'https://app.applify.id/settings?gmail=error&reason=scope_denied', String(tokenScope))  // dialihkan dengan galat scope
      assert.equal(row, undefined, 'sesi Gmail tidak boleh disimpan bila gmail.send dicabut')  // sesi tidak disimpan
      assert.equal(calls.some((u) => u.includes('/oauth2/v2/userinfo')), false, 'tidak perlu memanggil userinfo bila scope inti ditolak')  // userinfo tidak dipanggil
      assert.deepEqual(status.json(), { gmail: false, connected: false, needs_reconnect: false, email: null })  // status tidak tersambung
    }
  })
})

// Perilaku: bila hanya gmail.send disetujui (userinfo 403), tersambung tanpa email dan peringatan tanpa alamat email.
test('OAuth review GAP-10: bila hanya gmail.send disetujui (userinfo 403), tetap tersambung dengan gmail_email null dan log peringatan tanpa PII', async () => {
  await withEncryptionKey(async () => {  // dengan kunci uji
    const warnings: string[] = []  // penampung peringatan
    const origWarn = console.warn  // simpan console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))  // ganti dengan penangkap
    try {  // try/finally
      const { res, row, status } = await runCallbackWithFetch({  // jalankan
        tokenScope: 'https://www.googleapis.com/auth/gmail.send',  // hanya gmail.send
        userinfo: () => new Response('{"error":"insufficient_scope"}', { status: 403 }),  // userinfo 403
      })
      assert.match(String(res.headers.location), /gmail=connected/)  // tersambung
      assert.equal(row.is_active, true)  // sesi aktif
      assert.equal(row.session_data.gmail_email, null)  // email null
      assert.deepEqual(status.json(), { gmail: true, connected: true, needs_reconnect: false, email: null })  // status
      assert.ok(warnings.some((w) => /userinfo fetch failed.*403/.test(w)), JSON.stringify(warnings))  // ada peringatan userinfo gagal
      assert.ok(!warnings.some((w) => w.includes('@')), 'peringatan tidak boleh memuat alamat email')  // peringatan tanpa alamat email
    } finally {  // pulihkan console.warn
      console.warn = origWarn  // kembalikan
    }
  })
})
