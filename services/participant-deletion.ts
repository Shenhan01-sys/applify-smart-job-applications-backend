/*
 * =====================================================================================================
 * services/participant-deletion.ts  |  PENGHAPUSAN DATA SATU PESERTA PENELITIAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Formulir persetujuan peserta UAT menjanjikan data mereka dihapus sesudah penelitian. File ini berisi logika
 *   penghapusan itu: mendaftar semua berkas (Storage) dan baris tabel milik satu pengguna, menghapusnya dalam urutan yang
 *   benar, lalu memeriksa tidak ada sisa. Mode bawaan hanya MENGHITUNG (dry-run); menghapus butuh apply: true dan frasa
 *   konfirmasi. Laporannya hanya berisi jumlah, tanpa email, nama berkas, atau isi baris (privasi).
 *
 * POSISI DI ALUR APPLIFY
 *   Tidak dipanggil oleh rute API. Dipakai oleh skrip baris perintah scripts/hapus-data-peserta.ts (dijalankan manual oleh
 *   peneliti dengan npx tsx) yang membuat klien Supabase service role lalu memanggil deleteParticipantData(). Tes:
 *   tests/participant-deletion.test.ts dan tests/gel5-p2-hardening.test.ts memakai klien tiruan (DeletionClient).
 *
 * ANALOGI LARAVEL
 *   Mirip Artisan command berbahaya dengan opsi `--force` plus `confirm()`: dry-run secara bawaan, hapus hanya bila
 *   dikonfirmasi. Interface DeletionClient mirip kontrak (interface) repository yang bisa ditukar dengan tiruan saat tes.
 *
 * DAFTAR ISI
 *   USER_TABLES, USER_BUCKETS    tabel dan bucket Storage yang menyimpan data pengguna
 *   DeletionClient               kontrak operasi database/Storage yang dibutuhkan
 *   DeletionReport               bentuk laporan hasil
 *   UUID_RE, isMissingTableError, confirmationPhrase   pembantu validasi
 *   inventory()                  menghitung berkas dan baris (sebelum dan sesudah)
 *   deleteParticipantData()      fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa penghapusan lewat satu akun auth sudah menghapus banyak tabel?
 *   J: Menurut komentar lama, 28 tabel publik milik pengguna memakai FK `ON DELETE CASCADE`: menghapus akun auth
 *      menghapus baris-barisnya otomatis. Tabel `waitinglist` memakai SET NULL dan berkas Storage tidak ikut CASCADE, jadi
 *      keduanya dihapus lebih dulu secara terpisah.
 *   T: Bagaimana mencegah salah hapus?
 *   J: Tiga lapis: dry-run bawaan; user_id harus UUID valid; mode hapus butuh frasa "HAPUS-" + 8 karakter pertama user_id.
 *   T: Mengapa tabel yang belum ada tidak membuat proses gagal?
 *   J: Beberapa tabel baru berasal dari migrasi DRAFT yang belum tentu diterapkan di semua lingkungan (DB-09).
 *      isMissingTableError mengenali galatnya dan tabelnya dicatat di skippedTables.
 */
/**
 * Hapus seluruh data satu peserta penelitian (formulir persetujuan UAT menjanjikan data dihapus sesudah penelitian).
 * Audit privasi 25 November 2026.
 *
 * Isi database produksi yang diperiksa 25 November 2026:
 *   - 28 tabel publik milik pengguna memakai FK ON DELETE CASCADE, jadi ikut terhapus saat akun auth dihapus.
 *   - `waitinglist` memakai SET NULL (baris tetap ada, termasuk email), jadi dihapus terpisah lewat user_id dan email.
 *   - Berkas di bucket `resumes` dan `agent-screenshots` disimpan di folder `<user_id>/...` dan tidak ikut CASCADE.
 *
 * Bawaan: hanya menghitung (dry-run). Penghapusan butuh `apply: true`. Laporan hanya berisi jumlah, tanpa email,
 * nama berkas, atau isi baris.
 */
// Daftar nama tabel publik yang punya kolom `user_id`. `as const` menjadikan array tuple read-only dengan tipe literal; dipakai lewat
// `for (const table of USER_TABLES)`. Kalau diubah: tabel baru yang menyimpan data pengguna HARUS ditambahkan di sini, kalau tidak
// datanya tidak ikut dihitung di laporan dan tidak diperiksa sebagai sisa.
export const USER_TABLES = [
  'achievements', 'activity_logs', 'agent_security_codes', 'ai_applications', 'application_logs', 'applications',  // prestasi, log aktivitas, kode keamanan agen, lamaran AI, log lamaran, lamaran
  'approval_requests', 'approval_submit_claims', 'automation_queue', 'certifications', 'education', 'events_activities',  // persetujuan, klaim kirim, antrean tugas, sertifikasi, pendidikan, kegiatan
  'green_career_assessments', 'green_career_passes', 'notification_verification_codes', 'platform_sessions', 'projects',  // penilaian karier hijau, paspor karier hijau, kode verifikasi notifikasi, sesi platform, proyek
  'saved_jobs', 'subscriptions', 'user_automation_settings', 'user_extension_revocations', 'user_form_answers',  // lowongan tersimpan, langganan, pengaturan otomasi, pencabutan akses ekstensi, jawaban formulir
  'user_llm_keys', 'user_notification_settings', 'user_preferences', 'user_skills', 'work_experiences',  // kunci LLM milik pengguna, pengaturan notifikasi, preferensi, skill, pengalaman kerja
] as const  // larik tetap (tidak bisa diubah)
// Bucket Supabase Storage tempat berkas pengguna disimpan di folder `<user_id>/...`. Tidak ikut CASCADE, jadi dihapus manual.
export const USER_BUCKETS = ['resumes', 'agent-screenshots'] as const

// Kontrak "pintu" ke database dan Storage. Implementasi nyata ada di scripts/hapus-data-peserta.ts (memakai Supabase service role);
// tes memakai tiruan. Dengan begitu logika penghapusan bisa diuji tanpa menyentuh database sungguhan.
export interface DeletionClient {
  /** Semua path berkas di bawah `prefix` (rekursif). */
  listFiles(bucket: string, prefix: string): Promise<string[]>
  removeFiles(bucket: string, paths: string[]): Promise<void>  // hapus berkas di bucket
  countRows(table: string, column: string, value: string): Promise<number>  // hitung baris dengan nilai kolom tertentu
  deleteRows(table: string, column: string, value: string): Promise<void>  // hapus baris dengan nilai kolom tertentu
  /** Email akun auth, atau null bila akun tidak ada. Tidak pernah dicetak. */
  authEmail(userId: string): Promise<string | null>
  deleteAuthUser(userId: string): Promise<void>  // hapus akun otentikasi
}

// Isi laporan: jumlah berkas per bucket, jumlah baris per tabel, jumlah baris waitinglist, tabel yang dilewati karena belum ada,
// dan daftar sisa (leftovers) sesudah penghapusan, yang seharusnya kosong.
export interface DeletionReport {
  userId: string  // id pengguna
  applied: boolean  // true bila benar-benar menghapus (bukan simulasi)
  authUserFound: boolean  // apakah akun otentikasi ditemukan
  files: Record<string, number>  // jumlah berkas per bucket
  rows: Record<string, number>  // jumlah baris per tabel
  waitinglist: number  // jumlah baris waitinglist
  /** Tabel opsional (mis. migrasi DRAFT belum diterapkan) yang dilewati karena belum ada di DB (DB-09). */
  skippedTables?: string[]
  /** Sesudah apply: sisa baris atau berkas yang masih ada (harus kosong). */
  leftovers: string[]
}

// Format UUID baku: 8-4-4-4-12 digit heksadesimal (`[0-9a-f]`), flag `i` = huruf besar/kecil boleh. Anchor `^` dan `$` = seluruh teks.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Mengenali galat "tabel tidak ada": kode Postgres '42P01' (undefined_table), kode PostgREST 'PGRST205' (tabel tidak ada di schema cache),
// atau pesan yang memuat frasa terkait (regex `relation .* does not exist`; `.*` = karakter apa saja). `as {...} | null | undefined`
// = pernyataan tipe supaya properti `code` dan `message` bisa dibaca dengan aman dari nilai bertipe unknown.
const isMissingTableError = (err: unknown): boolean => {
  // Anggap galat sebagai objek dengan kode dan pesan.
  const e = err as { code?: unknown; message?: unknown } | null | undefined
  // Kode galat.
  const code = String(e?.code ?? '')
  // Pesan galat.
  const msg = String(e?.message ?? err ?? '')
  // Tabel tidak ada: kode Postgres 42P01, kode PostgREST PGRST205, atau pesan yang menyebut tabel tidak ada.
  return code === '42P01' || code === 'PGRST205' || /does not exist|could not find the table|relation .* does not exist/i.test(msg)
}

/** Frasa yang harus diketik untuk mode hapus: "HAPUS-" + 8 karakter pertama user_id. */
// Frasa konfirmasi: "HAPUS-" + 8 karakter pertama user_id. Dipakai skrip (argumen --konfirmasi) dan diperiksa oleh deleteParticipantData.
export const confirmationPhrase = (userId: string): string => `HAPUS-${userId.slice(0, 8)}`

/**
 * Menghitung isi data pengguna: berkas per bucket (dan daftar path-nya), baris per tabel, dan baris waitinglist.
 *
 * Parameter: client, userId, email (email akun auth, atau null). Nilai kembali: { files, paths, rows, waitinglist, skippedTables }.
 * Langkah: (1) tiap bucket: listFiles di prefix `${userId}/`; (2) hitung baris `profiles` dengan kolom `id`; (3) tiap tabel di
 * USER_TABLES hitung baris dengan `user_id`; galat "tabel tidak ada" dicatat sebagai 0 dan masuk skippedTables, galat lain dilempar;
 * (4) hitung baris waitinglist menurut user_id, ditambah menurut email bila email ada.
 * Efek samping: hanya membaca (list dan count). Dipakai sebelum dan sesudah penghapusan.
 */
async function inventory(client: DeletionClient, userId: string, email: string | null) {
  const files: Record<string, number> = {}  // jumlah berkas per bucket
  const paths: Record<string, string[]> = {}  // daftar jalur berkas per bucket
  // Untuk tiap bucket penyimpanan.
  for (const bucket of USER_BUCKETS) {
    // Daftar berkas milik pengguna (folder berawalan id pengguna).
    paths[bucket] = await client.listFiles(bucket, `${userId}/`)
    // Jumlah berkas.
    files[bucket] = paths[bucket].length
  }
  // Hitung baris profil (id = id pengguna).
  const rows: Record<string, number> = { profiles: await client.countRows('profiles', 'id', userId) }
  // Tabel yang dilewati karena belum ada.
  const skippedTables: string[] = []
  // Untuk tiap tabel data pengguna.
  for (const table of USER_TABLES) {
    // try: tabel bisa saja belum ada di database.
    try {
      // Hitung baris milik pengguna.
      rows[table] = await client.countRows(table, 'user_id', userId)
    } catch (err) {  // galat saat menghitung
      // Tabel belum ada: dianggap 0 baris dan dicatat sebagai dilewati.
      if (isMissingTableError(err)) {
        rows[table] = 0
        skippedTables.push(table)
      } else {  // galat lain
        // Lempar kembali.
        throw err
      }
    }
  }
  // Hitung waitinglist berdasarkan id pengguna.
  let waitinglist = await client.countRows('waitinglist', 'user_id', userId)
  // Tambah yang cocok dengan email.
  if (email) waitinglist += await client.countRows('waitinglist', 'email', email)
  // Kembalikan inventaris.
  return { files, paths, rows, waitinglist, skippedTables }
}

/**
 * Fungsi utama: laporan (dry-run) atau penghapusan data satu peserta.
 *
 * Parameter: client = DeletionClient; userId = UUID pengguna; opts.apply (true = benar-benar menghapus); opts.confirmation = frasa konfirmasi.
 * Nilai kembali: DeletionReport.
 * Langkah kerja:
 *   1. userId bukan UUID -> lempar galat. apply true tetapi konfirmasi salah -> lempar galat.
 *   2. Ambil email akun (authEmail) lalu hitung isi data (inventory) sebagai "sebelum".
 *   3. Susun laporan. Tanpa apply -> kembalikan laporan (tidak ada yang dihapus).
 *   4. Hapus dalam urutan: berkas Storage (per 100 berkas), baris waitinglist (menurut user_id dan email), akun auth (CASCADE
 *      menghapus tabel publik), lalu tabel yang masih punya sisa baris (untuk tabel tanpa CASCADE yang mungkin ditambahkan kemudian), terakhir `profiles`.
 *   5. Hitung ulang (inventory "sesudah") dan catat sisa apa pun ke leftovers.
 * Efek samping: dengan apply true menghapus berkas dan baris secara permanen (tidak bisa dibatalkan).
 * Kalau diubah: memindahkan penghapusan akun auth ke awal membuat berkas Storage tidak lagi dikenali di folder pengguna oleh skrip lain;
 * menghapus pengecekan konfirmasi membuat salah ketik user_id bisa menghapus akun yang keliru.
 */
export async function deleteParticipantData(
  client: DeletionClient,
  userId: string,
  opts: { apply?: boolean; confirmation?: string } = {}
): Promise<DeletionReport> {
  // Id harus UUID: mencegah salah ketik.
  if (!UUID_RE.test(userId)) throw new Error('user_id harus UUID')
  // Mode hapus hanya bila apply tepat true; selain itu simulasi.
  const apply = opts.apply === true
  // Mode hapus wajib frasa konfirmasi yang tepat.
  if (apply && opts.confirmation !== confirmationPhrase(userId)) {
    // Frasa salah: lempar galat.
    throw new Error(`mode hapus butuh konfirmasi ${confirmationPhrase(userId)}`)
  }
  // Ambil email akun otentikasi.
  const email = await client.authEmail(userId)
  // Inventaris sebelum hapus.
  const before = await inventory(client, userId, email)
  // Spread bersyarat `...(kondisi ? { skippedTables } : {})`: properti skippedTables hanya disertakan bila ada tabel yang dilewati.
  const report: DeletionReport = {
    userId,  // id pengguna
    applied: apply,  // mode (hapus atau simulasi)
    authUserFound: email !== null,  // akun otentikasi ditemukan
    files: before.files,  // jumlah berkas
    rows: before.rows,  // jumlah baris
    waitinglist: before.waitinglist,  // jumlah waitinglist
    ...(before.skippedTables.length > 0 ? { skippedTables: before.skippedTables } : {}),  // tabel yang dilewati bila ada
    leftovers: [],  // sisa data setelah hapus (awalnya kosong)
  }
  // Simulasi: kembalikan laporan tanpa menghapus apa pun.
  if (!apply) return report

  // Tabel yang dilewati.
  const skippedSet = new Set(before.skippedTables)
  // Urutan: berkas dulu (tidak ikut CASCADE), lalu waitinglist (SET NULL), lalu akun auth (CASCADE ke tabel publik).
  for (const bucket of USER_BUCKETS) {
    // Daftar jalur berkas bucket ini.
    const list = before.paths[bucket]
    // Hapus berkas dalam kelompok 100 per panggilan (`list.slice(i, i + 100)`). Alasan angka 100 tidak tercatat di kode; kemungkinan
    // untuk membatasi ukuran satu permintaan hapus massal ke Storage (dugaan).
    for (let i = 0; i < list.length; i += 100) await client.removeFiles(bucket, list.slice(i, i + 100))
  }
  // Hapus waitinglist berdasarkan id pengguna.
  await client.deleteRows('waitinglist', 'user_id', userId)
  // Hapus waitinglist berdasarkan email.
  if (email) await client.deleteRows('waitinglist', 'email', email)
  // Hapus akun otentikasi bila ada.
  if (email !== null) await client.deleteAuthUser(userId)
  // Tabel tanpa CASCADE yang mungkin ditambahkan kemudian: dihapus langsung bila masih ada baris (lewati tabel DRAFT yang tidak ada).
  for (const table of USER_TABLES) {
    // Lewati tabel yang tidak ada.
    if (skippedSet.has(table)) continue
    // try: tabel bisa saja belum ada.
    try {
      // Hapus hanya bila masih ada baris.
      if ((await client.countRows(table, 'user_id', userId)) > 0) await client.deleteRows(table, 'user_id', userId)
    } catch (err) {  // galat saat menghitung atau menghapus
      // Tabel tidak ada: abaikan; galat lain dilempar.
      if (!isMissingTableError(err)) throw err
    }
  }
  // Hapus baris profil.
  if ((await client.countRows('profiles', 'id', userId)) > 0) await client.deleteRows('profiles', 'id', userId)

  // Inventaris setelah hapus.
  const after = await inventory(client, userId, email)
  // Berkas yang masih tersisa.
  for (const [bucket, n] of Object.entries(after.files)) if (n > 0) report.leftovers.push(`${bucket}: ${n} berkas`)
  // Baris yang masih tersisa.
  for (const [table, n] of Object.entries(after.rows)) if (n > 0) report.leftovers.push(`${table}: ${n} baris`)
  // Waitinglist yang masih tersisa.
  if (after.waitinglist > 0) report.leftovers.push(`waitinglist: ${after.waitinglist} baris`)
  // Kembalikan laporan (leftovers kosong berarti bersih).
  return report
}
