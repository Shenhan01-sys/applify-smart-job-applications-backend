/**
 * Penjaga anti-replay sekali pakai lintas-instans (BS-08.2 tiket OAuth & BS-05.2 webhook Kapso).
 *
 * Prioritas:
 *   1. Coba INSERT atomik ke `public.security_replay_tokens (scope, token_id, expires_at)`.
 *      - Bila sukses -> token sah & baru pertama kali dipakai (`consumed: true, duplicate: false`).
 *      - Bila melanggar kunci unik (`23505`) -> token sudah pernah dipakai (`consumed: false, duplicate: true`).
 *   2. Bila tabel belum dibuat di Supabase (`42P01`, `PGRST205`, `does not exist`, `schema cache`) atau
 *      `db` tidak memiliki tabel ini di tes tiruan -> jatuh ke `fallbackMap` in-memory berbatas ukuran
 *      agar layanan tetap jalan sebelum migrasi `DRAFT_2026-11-26_security_replay_tokens.sql` diterapkan.
 *
 * ============================================================================
 * KOMENTAR DOKUMENTASI TAMBAHAN (untuk sidang)
 * ============================================================================
 *
 * PERAN FILE
 * Menjawab satu pertanyaan: "apakah token/ID ini baru pertama kali dipakai?". Serangan "replay" = penyerang
 * merekam sebuah permintaan sah lalu mengirimnya ulang. Dua tempat di Applify rawan replay:
 * (a) tiket awal OAuth Gmail (sekali pakai, 120 detik); (b) webhook WhatsApp dari Kapso, yang bisa terkirim ganda.
 * `consumeReplayToken` "menghabiskan" token: panggilan pertama sukses, panggilan berikutnya dengan token yang sama
 * dilaporkan duplikat. Penyimpanannya di tabel database `security_replay_tokens` supaya berlaku lintas server
 * (cluster), dan bila tabel belum ada, memakai peta di memori sebagai cadangan.
 *
 * POSISI DI ALUR APPLIFY
 * Pemakai:
 * - api/routes/oauth.ts, rute `GET /api/oauth/google/start?ticket=...`: setelah `verifyState` lolos, memanggil
 *   `consumeReplayToken` dengan `scope: 'oauth_start_ticket'` dan `tokenId: payload.jti` (id unik tiket).
 *   Duplikat -> redirect gagal `invalid_state`.
 * - api/routes/notifications.ts, rute `POST /api/notifications/whatsapp/webhook` (webhook publik Kapso): setelah
 *   tanda tangan HMAC valid, memakai `scope: 'kapso_webhook'` dengan id pengiriman (`extractKapsoWebhookDeliveryId`
 *   dari services/kapso-whatsapp.service.ts). Duplikat -> jawaban `{ ok: true, updated: 0, duplicate: true }`.
 * File ini tidak memanggil modul lain; ia hanya memakai objek `db` yang diberikan pemanggil.
 *
 * ANALOGI LARAVEL
 * Mirip `Cache::add($key, true, $ttl)` (hanya berhasil bila kunci belum ada) atau INSERT ke tabel dengan UNIQUE
 * index lalu menangkap `QueryException` duplikat. Di sini kuncinya pasangan (scope, token_id).
 *
 * DAFTAR ISI
 * - ReplayScope : jenis token yang dikenali ('oauth_start_ticket' atau 'kapso_webhook')
 * - ReplayStoreDb, ConsumeReplayResult : tipe
 * - MAX_MEMORY_ENTRIES, MISSING_TABLE_RE : konstanta
 * - isMissingTableError(err), isUniqueViolation(err) : pengenal jenis galat database
 * - consumeInMemory(...) : jalur cadangan di memori
 * - consumeReplayToken(db, params) : fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa memakai INSERT lalu menangkap galat duplikat, bukan SELECT dulu baru INSERT?
 * J: SELECT lalu INSERT tidak atomik: dua permintaan serentak sama-sama melihat "belum ada" dan keduanya lolos.
 *    INSERT dengan primary key (scope, token_id) atomik di database: hanya satu yang berhasil, sisanya
 *    mendapat galat kode 23505 (unique_violation).
 * T: Apa yang terjadi bila tabelnya belum dibuat?
 * J: Postgres/PostgREST membalas galat 42P01 atau PGRST205. Kode menganggapnya "tabel belum ada" dan jatuh ke
 *    peta memori. Aman untuk satu proses, tetapi dua proses (cluster) tidak saling melihat peta itu. Berkas
 *    migrasinya di repo bertanda DRAF dan belum tentu sudah diterapkan di database yang berjalan.
 * T: Kenapa token kosong dianggap duplikat?
 * J: Gagal tertutup: tanpa id tidak ada yang bisa dicegah ulang, jadi permintaan ditolak (dilaporkan sebagai
 *    `duplicate: true`) daripada diloloskan.
 */

/**
 * Jenis token yang dilindungi. Nilainya juga dibatasi oleh CHECK constraint di tabel database.
 * Kalau diubah: menambah jenis baru butuh perubahan CHECK di migrasi SQL juga, kalau tidak INSERT ditolak database.
 */
export type ReplayScope = 'oauth_start_ticket' | 'kapso_webhook'

/** Bentuk minimal klien database: cukup punya `from(tabel)`. Klien Supabase asli cocok; tes memberi tiruan. */
export interface ReplayStoreDb {
  from(table: string): any  // nama tabel diberikan, hasilnya objek pembangun query (tipe any karena tiruan tes)
}

/**
 * Hasil `consumeReplayToken`.
 * - consumed : true bila token baru dipakai pertama kali sekarang.
 * - duplicate: true bila token sudah pernah dipakai (atau tidak valid).
 * - store    : 'db' = keputusan dari database (lintas server); 'memory' = keputusan dari peta lokal proses ini.
 */
export interface ConsumeReplayResult {
  consumed: boolean  // true bila token baru berhasil dicatat (boleh dipakai)
  duplicate: boolean  // true bila token sudah pernah dicatat (replay, harus ditolak)
  store: 'db' | 'memory'  // tempat pencatatan yang dipakai: tabel database atau peta memori proses
}

// Batas jumlah entri di peta memori (5000; `5_000` = pemisah angka agar mudah dibaca, nilainya 5000).
// Mencegah memori membengkak bila banyak token masuk. Bila penuh, entri tertua dibuang.
const MAX_MEMORY_ENTRIES = 5_000
// Regex pencocok teks pesan galat "tabel tidak ada": `does not exist` (Postgres), `schema cache` (PostgREST),
// kode 42P01 / PGRST205, atau kata `relation`. Tanda `|` = atau; flag `i` = tak peduli huruf besar/kecil.
// Perhatikan `relation` cukup umum (mis. "relation ... violates ..."), jadi galat lain yang memuat kata itu
// juga dianggap "tabel tidak ada".
const MISSING_TABLE_RE = /does not exist|schema cache|42P01|PGRST205|relation/i

/**
 * Apakah galat database berarti "tabel belum ada"? 42P01 = undefined_table (Postgres); PGRST205 = tabel tidak
 * ditemukan di schema cache PostgREST (API Supabase). Kalau kode tidak cocok, cek teks pesan dengan regex di atas.
 */
function isMissingTableError(err: any): boolean {
  // Tidak ada galat: bukan masalah tabel.
  if (!err) return false
  // Kode galat sebagai teks ('' bila tidak ada).
  const code = String(err.code ?? '')
  // Kode Postgres 42P01 (undefined_table) atau PostgREST PGRST205 (tabel tak ada di cache skema): pasti tabel hilang.
  if (code === '42P01' || code === 'PGRST205') return true
  // Kode lain: cek lewat teks pesan memakai regex.
  return MISSING_TABLE_RE.test(String(err.message ?? ''))
}

/**
 * Apakah galat berarti "melanggar kunci unik"? 23505 = unique_violation (Postgres). Pencocokan pesan
 * (`duplicate key` atau `unique constraint`) menjadi cadangan bila kode tidak diteruskan klien.
 */
function isUniqueViolation(err: any): boolean {
  // Tanpa galat: bukan pelanggaran unik.
  if (!err) return false
  // Kode galat sebagai teks.
  const code = String(err.code ?? '')
  // 23505 = kode Postgres untuk unique_violation: token yang sama sudah tercatat.
  if (code === '23505') return true
  // Cadangan: cek teks pesan "duplicate key" atau "unique constraint" tanpa peduli huruf besar-kecil.
  return /duplicate key|unique constraint/i.test(String(err.message ?? ''))
}

/**
 * Jalur cadangan: periksa dan catat token di peta memori proses ini.
 *
 * Parameter : `map` peta kunci -> waktu kedaluwarsa (epoch ms); `key` gabungan "scope:tokenId";
 *             `expiresAtMs` kapan token kedaluwarsa; `nowMs` waktu sekarang.
 * Kembali   : `{ consumed: true }` bila baru, `{ duplicate: true }` bila sudah ada; `store` selalu 'memory'.
 * Langkah   : 1) buang semua entri yang sudah kedaluwarsa (`exp <= nowMs`); menghapus entri Map saat iterasi
 *                diperbolehkan di JavaScript;
 *             2) bila kunci sudah ada -> duplikat;
 *             3) bila peta penuh -> buang entri tertua (`map.keys().next().value` = kunci pertama yang dimasukkan,
 *                karena Map mengingat urutan penyisipan);
 *             4) simpan kunci baru dengan waktu kedaluwarsanya.
 * Efek samping: mengubah `map` (peta milik pemanggil, bertahan selama proses hidup).
 * Kalau diubah: bila langkah 1 dihapus, token kedaluwarsa menumpuk sampai batas 5000; bila langkah 3 dihapus,
 *             peta bisa tumbuh tanpa batas.
 */
function consumeInMemory(map: Map<string, number>, key: string, expiresAtMs: number, nowMs: number): ConsumeReplayResult {
  // Bersihkan dulu entri yang sudah kedaluwarsa. Menghapus dari Map saat iterasi aman di JavaScript.
  for (const [k, exp] of map) {
    if (exp <= nowMs) map.delete(k)  // kedaluwarsa: hapus
  }
  // Kunci sudah ada dan belum kedaluwarsa: ini replay.
  if (map.has(key)) {
    // Tolak: consumed false, duplicate true.
    return { consumed: false, duplicate: true, store: 'memory' }
  }
  // Peta sudah penuh (5000 entri): buang satu entri tertua agar memori tidak membengkak.
  if (map.size >= MAX_MEMORY_ENTRIES) {
    // Map mempertahankan urutan penyisipan, jadi kunci pertama = entri tertua.
    const oldest = map.keys().next().value
    // Hapus bila ada (undefined hanya bila peta kosong).
    if (oldest !== undefined) map.delete(oldest)
  }
  // Catat kunci baru beserta waktu kedaluwarsanya (milidetik sejak epoch).
  map.set(key, expiresAtMs)
  // Berhasil: token baru, consumed true, duplicate false.
  return { consumed: true, duplicate: false, store: 'memory' }
}

/**
 * "Habiskan" sebuah token sekali pakai: berhasil sekali, duplikat sesudahnya.
 *
 * Parameter : `db` klien database (boleh null/undefined: langsung ke memori);
 *             `params.scope` jenis token; `params.tokenId` id unik token (dipotong 256 karakter);
 *             `params.expiresAtMs` kapan token kedaluwarsa (epoch ms);
 *             `params.nowMs` waktu sekarang (opsional, untuk tes); `params.fallbackMap` peta memori milik pemanggil.
 * Kembali   : Promise<ConsumeReplayResult>.
 * Langkah   : 1) rapikan `tokenId`; kosong -> duplikat (gagal tertutup);
 *             2) cek cepat di peta memori: bila sudah tercatat dan belum kedaluwarsa -> duplikat tanpa ke database;
 *             3) bila ada `db`: INSERT ke `security_replay_tokens`
 *                (padanan SQL: INSERT INTO security_replay_tokens (scope, token_id, expires_at) VALUES (...)).
 *                - sukses -> catat juga di memori, kembalikan consumed (store 'db');
 *                - galat kunci unik -> duplikat (store 'db');
 *                - galat lain yang bukan "tabel tidak ada" (mis. jaringan putus) -> putuskan lewat memori saja;
 *                - "tabel tidak ada" atau pengecualian -> jatuh ke langkah 4;
 *             4) putuskan lewat `consumeInMemory`.
 * Efek samping: menulis satu baris ke tabel (bila tersedia) dan mengubah `fallbackMap`.
 * Kasus tepi : bila DB galat sementara lalu pulih, token yang sama bisa lolos sekali lagi di proses lain
 *             karena keputusan sebelumnya hanya di memori.
 * Kalau diubah: menukar urutan (INSERT dulu vs cek memori dulu) hanya memengaruhi jumlah panggilan ke database;
 *             menghapus penanganan 23505 membuat setiap token duplikat dianggap galat.
 */
export async function consumeReplayToken(
  db: ReplayStoreDb | null | undefined,  // klien database (null atau undefined berarti hanya memori yang dipakai)
  params: {  // parameter lain dikelompokkan dalam satu objek
    scope: ReplayScope  // jenis token (oauth_start_ticket atau kapso_webhook)
    tokenId: string  // id unik token dari pemanggil
    expiresAtMs: number  // kapan token kedaluwarsa (milidetik sejak epoch)
    nowMs?: number  // waktu sekarang (opsional, untuk tes); bawaan Date.now()
    fallbackMap: Map<string, number>  // peta memori cadangan milik pemanggil
  }
): Promise<ConsumeReplayResult> {
  // Waktu sekarang: pakai parameter bila diberikan (untuk tes), jika tidak Date.now().
  const nowMs = params.nowMs ?? Date.now()
  // `String(x ?? '')` = ubah ke string aman (null/undefined menjadi ''); `slice(0, 256)` sesuai batas CHECK di tabel.
  const tokenId = String(params.tokenId ?? '').trim().slice(0, 256)
  // Id kosong setelah dibersihkan: tidak bisa dilacak, perlakukan sebagai duplikat (ditolak) supaya aman.
  if (!tokenId) return { consumed: false, duplicate: true, store: 'memory' }
  // Kunci memori memuat scope agar token jenis berbeda dengan id sama tidak saling bentrok.
  const memKey = `${params.scope}:${tokenId}`

  // Cek cepat di memori proses sendiri lebih dulu (hindari round-trip ganda untuk replay beruntun).
  const existingExp = params.fallbackMap.get(memKey)
  // Kunci ada di memori dan belum kedaluwarsa: sudah dipakai di proses ini.
  if (existingExp !== undefined && existingExp > nowMs) {
    // Tolak sebagai duplikat tanpa menyentuh database.
    return { consumed: false, duplicate: true, store: 'memory' }
  }

  // Ada klien database: coba catat ke tabel security_replay_tokens (jalur utama, berlaku lintas proses).
  if (db) {
    // try: galat tak terduga (misalnya tabel tiruan tak lengkap) ditangkap di catch di bawah.
    try {
      // Pilih tabel.
      const table = db.from('security_replay_tokens')
      // Lanjut hanya bila tabel punya fungsi insert (tiruan tes mungkin tidak).
      if (table && typeof table.insert === 'function') {
        // `await table.insert({...})` mengirim INSERT; supabase-js tidak melempar saat galat database,
        // melainkan mengembalikan `{ error }`, sehingga `res?.error` yang diperiksa.
        const res = await table.insert({  // SQL padanan: INSERT INTO security_replay_tokens (scope, token_id, expires_at) VALUES (...)
          scope: params.scope,  // scope token
          token_id: tokenId,  // id token (kunci unik bersama scope)
          expires_at: new Date(params.expiresAtMs).toISOString(),  // waktu kedaluwarsa dalam format ISO
        })
        // Galat dari database (null bila sukses).
        const err = res?.error ?? null
        // Sukses: token baru. Catat juga di memori supaya pemanggilan berikutnya di proses ini cepat ditolak.
        if (!err) {
          // Catat juga di peta memori.
          consumeInMemory(params.fallbackMap, memKey, params.expiresAtMs, nowMs)
          // Token baru dan tersimpan di database: boleh dipakai.
          return { consumed: true, duplicate: false, store: 'db' }
        }
        // Kunci unik dilanggar: token ini sudah pernah dicatat (oleh proses ini atau proses lain) -> duplikat.
        if (isUniqueViolation(err)) {
          // Catat juga di peta memori.
          consumeInMemory(params.fallbackMap, memKey, params.expiresAtMs, nowMs)
          // Duplikat: ditolak.
          return { consumed: false, duplicate: true, store: 'db' }
        }
        // Galat selain "tabel tidak ada" dan bukan duplikat (misalnya jaringan putus).
        if (!isMissingTableError(err)) {
          // Galat DB lain (mis. jaringan sesaat): tetap lindungi di memori agar proses tidak gagal terbuka.
          return consumeInMemory(params.fallbackMap, memKey, params.expiresAtMs, nowMs)
        }
      }
    } catch {  // tabel tak bisa dipakai (atau tiruan tanpa tabel): lanjut ke memori
      // Tabel belum ada atau DB tiruan tanpa tabel ini -> fallback memori aman.
    }
  }

  // Sampai di sini: tidak ada db, atau tabel belum ada. Putuskan sepenuhnya lewat memori proses ini.
  return consumeInMemory(params.fallbackMap, memKey, params.expiresAtMs, nowMs)
}
