/**
 * ============================================================================
 * services/keyed-mutex.ts : kunci (mutex) per kunci, di dalam satu proses
 * ============================================================================
 *
 * PERAN FILE
 * Menyediakan kelas `KeyedMutex`: antrean "satu per satu" untuk pekerjaan async yang memakai kunci teks yang
 * sama. Dua permintaan dengan kunci sama (mis. pengguna A + aksi ai_request) dijalankan bergantian menurut
 * urutan datang. Dua permintaan dengan kunci berbeda (pengguna A vs pengguna B) berjalan bersamaan tanpa
 * saling menunggu. Gunanya mencegah "balapan" (race condition) pola periksa-lalu-tulis, yaitu beberapa
 * permintaan paralel sama-sama membaca hitungan lama sebelum ada yang sempat menulis.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai oleh services/ai-guard.service.ts (penjaga batas laju dan kuota AI). Di sana ada satu
 *   `sharedLocks = new KeyedMutex()` per proses, dan `check()` serta `checkActionRateLimit()` membungkus
 *   pemeriksaan batas laju dengan `locks.run(`${userId}|${action}`, ...)`.
 * - Rute yang akhirnya lewat ai-guard: rute AI di api/routes/ai.ts (POST /api/ai/cover-letter, /answer,
 *   /extract-skills, /analyze-match, /fill-form, /cv, /cv/evaluate lewat `guard.check`), api/routes/approval.ts
 *   (persiapan dan regenerate lewat `checkActionRateLimit`), dan api/routes/jobs.ts (unggah poster lewat
 *   `checkActionRateLimit`). Impor profil (api/routes/profile-import.ts) memakai `checkImportRate`, yang
 *   ikut menggunakan ai-guard.
 * - File ini tidak memanggil modul lain.
 *
 * ANALOGI LARAVEL
 * Mirip `Cache::lock('kunci')->block(...)` atau `DB::transaction` dengan `lockForUpdate()` di Laravel, tetapi
 * jauh lebih sederhana: kuncinya hanya hidup di memori satu proses Node, bukan di Redis atau database.
 *
 * DAFTAR ISI
 * - KeyedMutex : kelas; `run(key, fn)` menjalankan `fn` secara serial per `key`; `size` jumlah kunci aktif
 * - NO_LOCK : pengganti "kunci palsu" untuk tes
 * - KeyedLock : tipe minimal (hanya method `run`) agar pemanggil bisa diberi KeyedMutex asli atau NO_LOCK
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa mutex ini tidak cukup untuk mencegah balapan di production?
 * J: Mutex hanya terlihat oleh satu proses Node. Backend bisa jalan lebih dari satu proses (PM2 mode cluster
 *    atau beberapa replika), dan tiap proses punya Map sendiri. Karena itu ai-guard memakai RPC database
 *    `consume_ai_rate_slot` yang atomik sebagai jalur utama, dan mutex ini hanya lapis tambahan.
 * T: Apa yang terjadi kalau `fn` melempar galat?
 * J: Blok `finally` tetap memanggil `release()`, sehingga antrean berikutnya tetap jalan. Galatnya sendiri
 *    diteruskan ke pemanggil (tidak ditelan).
 * T: Apakah kunci menumpuk di memori selamanya?
 * J: Tidak. Di `finally`, kunci dihapus dari Map bila ekornya masih milik pemanggil ini (artinya tidak ada
 *    pemanggil berikutnya yang menunggu). `size` kembali ke 0 setelah semua selesai.
 */

/**
 * Mutex per kunci di dalam satu proses Node. Pemanggil dengan kunci yang sama dijalankan satu per satu menurut
 * urutan datang; kunci berbeda tidak saling menunggu.
 *
 * Hanya berlaku dalam SATU proses. Dua proses (PM2 mode cluster, dua replika) tidak saling melihat kunci ini.
 *
 * Cara kerjanya (ide "rantai promise"): untuk tiap kunci, Map `tails` menyimpan Promise "ekor antrean", yaitu
 * promise yang baru selesai setelah pemegang terakhir melepas kunci. Pemanggil baru menunggu ekor itu, lalu
 * memasang ekor baru miliknya sendiri sebagai pintu bagi pemanggil sesudahnya.
 */
export class KeyedMutex {
  // Map<kunci, promise ekor antrean>. `Promise<void>` = promise yang tidak membawa nilai, hanya sinyal "selesai".
  // `readonly` berarti referensi Map-nya tidak boleh diganti (isinya tetap boleh berubah).
  private readonly tails = new Map<string, Promise<void>>()

  /** Jumlah kunci yang sedang dipegang atau ditunggu; kembali ke 0 bila semua pemanggil selesai. */
  get size(): number {
    // Jumlah entri antrean saat ini.
    return this.tails.size
  }

  /**
   * Jalankan `fn` setelah semua pemanggil sebelumnya dengan `key` yang sama selesai.
   *
   * Parameter : `key` kunci antrean (mis. `${userId}|ai_request`); `fn` fungsi async yang dilindungi.
   *             `<T>` adalah generics: tipe nilai kembalian `fn` diteruskan apa adanya ke pemanggil.
   * Kembali   : hasil `fn` (Promise<T>).
   * Langkah   :
   *   1) Ambil ekor antrean saat ini (`prev`). Bila belum ada, pakai promise yang sudah selesai (langsung lanjut).
   *   2) Buat `gate`, promise baru yang fungsi penyelesaiannya (`release`) disimpan di variabel luar.
   *   3) Pasang ekor baru `tail = prev.then(() => gate)` ke Map: ekor ini baru selesai bila `prev` selesai
   *      DAN `gate` dilepas. Pemanggil berikutnya akan menunggu ekor ini.
   *   4) `await prev`: tunggu giliran.
   *   5) Jalankan `fn`, dan di `finally` panggil `release()` lalu bersihkan Map bila ekornya masih milik kita.
   * Kasus tepi : bila `fn` melempar galat, `finally` tetap jalan sehingga giliran berikutnya tidak macet.
   *              `gate` tidak pernah ditolak (reject), jadi rantai tidak putus.
   * Efek samping: mengubah Map `tails` (menambah dan menghapus kunci).
   * Kalau diubah: bila `release()` dipindah keluar dari `finally`, satu galat di `fn` membuat kunci itu macet
   *              selamanya dan semua permintaan berikutnya untuk kunci yang sama menggantung.
   */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    // `??` = pakai nilai kanan bila kiri null/undefined. Tanpa ekor sebelumnya, tidak perlu menunggu siapa pun.
    const prev = this.tails.get(key) ?? Promise.resolve()
    // Tanda seru `!` pada `release!` = janji ke TypeScript bahwa variabel pasti terisi sebelum dipakai
    // (diisi sinkron di dalam constructor Promise di bawah).
    let release!: () => void
    // Gerbang: promise yang baru selesai saat release() dipanggil.
    const gate = new Promise<void>((resolve) => {
      release = resolve  // simpan fungsi resolve sebagai release
    })
    // `gate` hanya pernah di-resolve, tidak pernah ditolak, jadi rantai ini tidak putus walau `fn` melempar.
    const tail = prev.then(() => gate)
    // Pasang ekor baru untuk kunci ini.
    this.tails.set(key, tail)
    // Tunggu giliran: pemanggil sebelumnya selesai.
    await prev
    // try/finally: gerbang selalu dibuka walau fn gagal.
    try {
      // Jalankan pekerjaan milik pemanggil (hanya satu per kunci pada satu waktu).
      return await fn()
    } finally {
      // Buka gerbang: pemanggil berikutnya boleh jalan.
      release()
      // Hapus kunci hanya bila belum ada pemanggil baru yang menggantikan ekor (kalau sudah ada, ekor itu
      // yang bertugas membersihkan nanti).
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}

/**
 * Pengganti yang tidak menserialkan apa pun; hanya untuk tes yang memperagakan balapan tanpa kunci.
 *
 * `run` langsung memanggil `fn` tanpa antrean. `as const` membuat objek ini read-only dan bertipe persis.
 * Kalau diubah: bila NO_LOCK dipakai di produksi, balapan periksa-lalu-catat di ai-guard muncul lagi.
 */
export const NO_LOCK = { run: <T>(_key: string, fn: () => Promise<T>) => fn() } as const  // pengganti yang langsung menjalankan fn tanpa antrean (untuk tes atau pemanggil tanpa kunci)

/**
 * Bentuk minimal yang dipakai penjaga: KeyedMutex asli atau NO_LOCK.
 * `Pick<KeyedMutex, 'run'>` = tipe utilitas TypeScript yang mengambil hanya properti `run` dari KeyedMutex,
 * jadi objek apa pun yang punya method `run(key, fn)` yang cocok diterima (tipe struktural, "duck typing").
 */
export type KeyedLock = Pick<KeyedMutex, 'run'>  // tipe yang cukup punya metode run (KeyedMutex asli atau NO_LOCK)
