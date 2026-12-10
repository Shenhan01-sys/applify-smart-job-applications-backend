// Tes integrasi ringan untuk services/replay-guard.service.ts, api/routes/notifications.ts (webhook WhatsApp), dan api/routes/oauth.ts: pencegahan pemutaran ulang (replay) permintaan.
// Jenis: unit + Fastify app.inject dengan database palsu; satu tes membaca draf migrasi SQL sebagai teks. Jalankan: npx tsx --test tests/replay-guard-webhook-oauth.test.ts
// Latar: setiap token/ID pengiriman hanya boleh dipakai sekali; tabel DB dipakai lintas server, dan bila tabel belum ada dipakai memori lokal. Padanan Laravel: tes middleware idempotensi/nonce dengan cache dan tabel unik.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import crypto from 'node:crypto'  // crypto: pembuat tanda tangan HMAC untuk webhook
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { readFileSync } from 'node:fs'  // baca file draf SQL sebagai teks
import { consumeReplayToken } from '../services/replay-guard.service.js'  // penanda pakai-sekali token
import { extractKapsoWebhookDeliveryId, verifyKapsoWebhookTimestamp } from '../services/kapso-whatsapp.service.js'  // pembaca ID pengiriman dan pemeriksa waktu webhook Kapso
import { whatsappWebhookRoutes } from '../api/routes/notifications.js'  // rute webhook WhatsApp
import { oauthRoutes } from '../api/routes/oauth.js'  // rute OAuth Google

// Perilaku: replay-guard memakai tabel DB lintas-instans; bila tabel belum ada, jatuh ke memori lokal.
test('BS-08.2 & BS-05.2 replay-guard: memakai tabel DB lintas-instans bila tersedia, fallback ke memori bila tabel belum ada', async () => {
  const inserted = new Set<string>()  // kumpulan kunci yang sudah dipakai
  const dbWithTable = {  // database palsu dengan tabel security_replay_tokens
    from(table: string) {
      assert.equal(table, 'security_replay_tokens')  // memastikan tabel yang dipakai benar
      return {  // insert mengembalikan hasil
        async insert(row: { scope: string; token_id: string }) {
          const k = `${row.scope}:${row.token_id}`  // kunci gabungan lingkup dan ID token
          if (inserted.has(k)) return { error: { code: '23505', message: 'duplicate key value violates unique constraint' } }  // kunci ganda: kode 23505 (pelanggaran unik)
          inserted.add(k)  // catat kunci baru
          return { error: null }
        },
      }
    },
  }

  // Instans A memakai token -> sukses lewat DB
  const r1 = await consumeReplayToken(dbWithTable, {  // pemakaian pertama token
    scope: 'oauth_start_ticket',  // lingkup tiket mulai OAuth
    tokenId: 'jti-123',  // ID token unik
    expiresAtMs: Date.now() + 60_000,
    fallbackMap: new Map(),  // tanpa memori cadangan di jalur DB
  })
  assert.deepEqual(r1, { consumed: true, duplicate: false, store: 'db' })  // berhasil, disimpan di DB

  // Instans B (fallbackMap kosong!) mencoba token yang sama -> ditolak oleh kunci unik DB!
  const r2 = await consumeReplayToken(dbWithTable, {  // pemakaian kedua token yang sama
    scope: 'oauth_start_ticket',
    tokenId: 'jti-123',  // ID token yang sama
    expiresAtMs: Date.now() + 60_000,
    fallbackMap: new Map(),  // tanpa memori cadangan
  })
  assert.deepEqual(r2, { consumed: false, duplicate: true, store: 'db' })  // duplikat terdeteksi di DB

  // Tabel belum ada di DB (sebelum migrasi) -> fallback ke memori tanpa melempar
  const dbMissingTable = {  // database palsu tanpa tabel: kode 42P01 (relasi tidak ada)
    from() {
      return {  // insert selalu gagal
        async insert() {
          return { error: { code: '42P01', message: 'relation "public.security_replay_tokens" does not exist' } }  // galat relasi tidak ada
        },
      }
    },
  }
  const sharedMem = new Map<string, number>()  // memori bersama sebagai cadangan
  const m1 = await consumeReplayToken(dbMissingTable, {  // pemakaian pertama lewat memori
    scope: 'kapso_webhook',
    tokenId: 'msg-1',  // ID pesan pertama
    expiresAtMs: Date.now() + 60_000,
    fallbackMap: sharedMem,  // memori bersama
  })
  assert.deepEqual(m1, { consumed: true, duplicate: false, store: 'memory' })  // berhasil, disimpan di memori
  const m2 = await consumeReplayToken(dbMissingTable, {  // pemakaian kedua token yang sama
    scope: 'kapso_webhook',
    tokenId: 'msg-1',  // ID pesan yang sama
    expiresAtMs: Date.now() + 60_000,
    fallbackMap: sharedMem,  // memori yang sama
  })
  assert.deepEqual(m2, { consumed: false, duplicate: true, store: 'memory' })  // duplikat terdeteksi di memori
})

// Perilaku: webhook Kapso menolak timestamp basi (lebih dari 5 menit) dan membuang pengiriman duplikat.
test('BS-05.2 webhook Kapso: tolak timestamp basi (> 5 menit) dan deduplikasi replay payload yang sama', async () => {
  const now = new Date('2026-11-26T00:30:00Z')  // waktu beku
  const freshTs = String(Math.floor(now.getTime() / 1000) - 30)  // timestamp 30 detik lalu: segar
  const staleTs = String(Math.floor(now.getTime() / 1000) - 600)  // timestamp 10 menit lalu: basi

  assert.equal(verifyKapsoWebhookTimestamp({ 'x-webhook-timestamp': freshTs }, now).ok, true)  // segar diterima
  assert.deepEqual(verifyKapsoWebhookTimestamp({ 'x-webhook-timestamp': staleTs }, now), {  // basi ditolak
    ok: false,  // ok false
    reason: 'timestamp_expired',  // alasan timestamp_expired
  })
  assert.deepEqual(verifyKapsoWebhookTimestamp({ 'x-webhook-timestamp': 'not-a-ts' }, now), {  // bukan angka ditolak
    ok: false,
    reason: 'invalid_timestamp',  // alasan invalid_timestamp
  })

  const secret = 'kapso-test-secret-0123456789'  // secret webhook palsu
  const rawBody = Buffer.from(  // isi webhook pesan masuk
    JSON.stringify({  // isi webhook diubah jadi JSON
      type: 'whatsapp.message.received',
      message: { id: 'wamid-replay-1', from: '+6281234567890' },  // pesan masuk dengan ID unik
    }),
    'utf8'
  )
  assert.equal(extractKapsoWebhookDeliveryId(rawBody, {}, JSON.parse(rawBody.toString('utf8'))), 'msg:wamid-replay-1')  // ID pengiriman dibaca dari isi pesan

  const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')  // tanda tangan HMAC SHA-256 yang sah
  let inboundUpdates = 0  // penghitung update ke database
  const fakeDb: any = {  // database palsu: tabel replay tidak ada, tabel pengaturan menerima update
    from(table: string) {  // from: pilih tabel
      if (table === 'security_replay_tokens') {  // tabel replay: kode 42P01 sehingga memori lokal dipakai
        return { async insert() { return { error: { code: '42P01', message: 'relation does not exist' } } } }
      }
      return {  // tabel pengaturan notifikasi
        update() {  // update pengaturan WhatsApp
          inboundUpdates++  // hitung update
          return {
            eq() { return this },  // eq mengembalikan dirinya
            select: async () => ({ data: [{ id: 'pref-1' }], error: null }),
          }
        },
      }
    },
  }

  const app = Fastify()  // aplikasi Fastify
  await app.register(whatsappWebhookRoutes, {  // daftarkan rute webhook WhatsApp
    prefix: '/api/notifications',  // awalan rute
    db: fakeDb,
    env: { KAPSO_WEBHOOK_SECRET: secret },  // env dengan secret
    now: () => now,  // waktu beku
  })

  // Timestamp basi -> 401
  const rStale = await app.inject({  // kirim dengan timestamp basi
    method: 'POST',  // metode POST
    url: '/api/notifications/whatsapp/webhook',
    headers: {  // header webhook
      'content-type': 'application/json',
      'x-webhook-signature': sig,  // tanda tangan sah
      'x-webhook-timestamp': staleTs,  // timestamp basi
    },
    payload: rawBody,  // isi mentah
  })
  assert.equal(rStale.statusCode, 401)  // 401 Unauthorized
  assert.equal(inboundUpdates, 0)  // tidak ada update

  // Pengiriman pertama -> 200 updated: 1
  const r1 = await app.inject({  // kirim dengan timestamp segar
    method: 'POST',
    url: '/api/notifications/whatsapp/webhook',  // alamat webhook WhatsApp
    headers: {
      'content-type': 'application/json',  // tipe isi JSON
      'x-webhook-signature': sig,  // tanda tangan sah
      'x-webhook-timestamp': freshTs,  // timestamp segar
    },
    payload: rawBody,
  })
  assert.equal(r1.statusCode, 200)  // 200 OK
  assert.equal(r1.json().updated, 1)  // satu baris diperbarui

  // Replay pengiriman kedua -> 200 duplicate: true, updated: 0 (tidak memperpanjang jendela 24 jam)
  const r2 = await app.inject({  // kirim lagi isi yang sama
    method: 'POST',  // metode POST
    url: '/api/notifications/whatsapp/webhook',
    headers: {  // header webhook
      'content-type': 'application/json',
      'x-webhook-signature': sig,  // tanda tangan sama
      'x-webhook-timestamp': freshTs,  // timestamp segar
    },
    payload: rawBody,  // isi mentah sama
  })
  assert.equal(r2.statusCode, 200)  // 200 OK
  assert.equal(r2.json().duplicate, true)  // ditandai duplikat
  assert.equal(r2.json().updated, 0)  // tidak ada update baru
  assert.equal(inboundUpdates, 1)  // jumlah update tetap satu
  await app.close()
})

// Perilaku: tiket mulai OAuth menolak replay lintas dua instans server lewat tabel bersama.
test('BS-08.2 OAuth start ticket menolak replay lintas dua instans server lewat tabel security_replay_tokens', async () => {
  const prevKey = process.env.SESSION_ENCRYPTION_KEY  // simpan kunci enkripsi sesi lama
  process.env.SESSION_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'  // kunci enkripsi uji
  const sharedTokens = new Set<string>()  // penampung token bersama dua server
  const sharedDb: any = {  // database bersama
    from(table: string) {  // from: pilih tabel
      if (table === 'security_replay_tokens') {  // tabel replay bersama
        return {
          async insert(row: { scope: string; token_id: string }) {  // insert: tolak bila sudah ada
            const k = `${row.scope}:${row.token_id}`  // kunci gabungan lingkup dan ID token
            if (sharedTokens.has(k)) return { error: { code: '23505', message: 'duplicate key' } }  // kunci ganda: 23505
            sharedTokens.add(k)  // catat kunci baru
            return { error: null }
          },
        }
      }
      return { select() { return this }, eq() { return this }, maybeSingle: async () => ({ data: null, error: null }) }  // tabel lain: rantai query palsu
    },
  }

  const env = {  // env OAuth palsu
    GOOGLE_CLIENT_ID: 'client-123',
    GOOGLE_CLIENT_SECRET: 'secret-123',
    GOOGLE_REDIRECT_URI: 'https://api.applify.test/api/oauth/google/callback',
    FRONTEND_URL: 'https://applify.test',
    SESSION_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  }

  const appA = Fastify()  // server A
  const appB = Fastify()  // server B
  try {  // try/finally: pulihkan env
    await appA.register(oauthRoutes, { prefix: '/api/oauth', db: sharedDb, env, resolveUserId: async () => 'user-1' })  // daftarkan rute OAuth di server A
    await appB.register(oauthRoutes, { prefix: '/api/oauth', db: sharedDb, env, resolveUserId: async () => 'user-1' })  // daftarkan rute OAuth di server B

    const initRes = await appA.inject({ method: 'POST', url: '/api/oauth/google/init' })  // minta URL mulai OAuth dari server A
    assert.equal(initRes.statusCode, 200)  // 200 OK
    const startUrl = new URL(initRes.json().url)  // ambil path dan query tiket
    const startPathAndQuery = `${startUrl.pathname}${startUrl.search}`

    // Instans A memakai tiket -> redirect ke Google
    const rA = await appA.inject({ method: 'GET', url: startPathAndQuery })  // server A memakai tiket: dialihkan ke Google
    assert.equal(rA.statusCode, 302)  // 302 Redirect
    assert.match(String(rA.headers.location), /^https:\/\/accounts\.google\.com\//)  // lokasi mengarah ke akun Google

    // Instans B mencoba replay tiket yang sama -> ditolak ke invalid_state!
    const rB = await appB.inject({ method: 'GET', url: startPathAndQuery })  // server B memakai tiket yang sama
    assert.equal(rB.statusCode, 302)  // 302 Redirect
    assert.match(String(rB.headers.location), /reason=invalid_state/)  // dialihkan dengan alasan invalid_state (tiket sudah dipakai)

    // Pastikan berkas draf SQL migrasi memuat tabel & RLS service_role only
    const sql = readFileSync(new URL('../../database/migrations/DRAFT_2026-11-26_security_replay_tokens.sql', import.meta.url), 'utf8')  // baca draf migrasi tabel replay
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.security_replay_tokens/)  // membuat tabel security_replay_tokens
    assert.match(sql, /ENABLE ROW LEVEL SECURITY/)  // RLS diaktifkan
    assert.match(sql, /REVOKE ALL ON TABLE public\.security_replay_tokens FROM PUBLIC, anon, authenticated/)  // hak akses dicabut dari peran publik
  } finally {
    await appA.close()  // tutup server A
    await appB.close()  // tutup server B
    if (prevKey === undefined) delete process.env.SESSION_ENCRYPTION_KEY  // pulihkan atau hapus env
    else process.env.SESSION_ENCRYPTION_KEY = prevKey
  }
})
