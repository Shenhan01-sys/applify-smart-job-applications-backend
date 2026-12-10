/**
 * ============================================================================
 * services/quota-status.ts : pembaca hasil kuota draf AI bulanan
 * ============================================================================
 *
 * PERAN FILE
 * Setiap pengguna punya jatah draf lamaran AI per bulan (Free 10, Pro 100). Jumlah terpakai dan sisanya
 * dihitung di database lewat fungsi Postgres `get_quota_status` dan `consume_monthly_apply` (dipanggil dengan
 * `supabase.rpc(...)`; di kode backend hanya `get_quota_status` yang dipanggil, `consume_monthly_apply`
 * dipakai Edge Function di sisi frontend). File ini hanya menerjemahkan jawaban mentah fungsi itu menjadi objek rapi
 * `QuotaSummary { quota, used, remaining, allowed }`. File ini TIDAK menghitung kuota dari nol dan TIDAK
 * menegakkan batas; penegak batasnya ada di database dan di services/ai-guard.service.ts.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/ai-guard.service.ts, metode `checkLocked`: setelah `db.rpc('get_quota_status', ...)`,
 *   hasilnya diparse dengan `parseQuotaStatus(data)`; bila `remaining` (dikurangi draf yang sedang berjalan)
 *   <= 0, rute dijawab 429 `quota_exhausted`.
 * - Rute yang terdampak lewat ai-guard: POST /api/ai/cover-letter (api/routes/ai.ts, satu-satunya rute yang
 *   memakai kuota: `consumesDraft: true`) dan rute AI lain yang memanggil `guard.check`
 *   (/answer, /extract-skills, /analyze-match, /fill-form, /cv, /cv/evaluate) yang ikut memeriksa kuota tetapi
 *   tidak menghabiskannya.
 * - Salinan logika ini juga ada di sisi frontend: supabase/functions/_shared/quota.ts (Edge Function
 *   generate-application). Backend dan frontend paket terpisah, jadi kodenya diduplikasi dan dijaga sama oleh tes.
 * - File ini tidak memanggil modul lain.
 *
 * ANALOGI LARAVEL
 * Seperti sebuah "Resource"/accessor yang merapikan hasil `DB::select('call get_quota_status(?)')` menjadi
 * objek bentuk tetap. Di Laravel hasil prosedur tersimpan juga berupa array baris, bukan satu objek.
 *
 * DAFTAR ISI
 * - DEFAULT_MONTHLY_QUOTA : angka kuota bila database tidak menjawab (10)
 * - FREE_MONTHLY_QUOTA, PRO_MONTHLY_QUOTA : jatah per paket (10 dan 100)
 * - monthlyQuotaForTier(tier) : ubah nama paket jadi jatah bulanan
 * - QuotaSummary : tipe hasil akhir
 * - count (internal) : pembersih angka dari nilai mentah
 * - parseQuotaStatus(raw) : fungsi utama pembaca hasil RPC
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa membaca `raw[0]`, bukan `raw.remaining` langsung?
 * J: Fungsi database dideklarasikan `returns table (...)`, sehingga PostgREST (lapisan API Supabase)
 *    mengirim ARRAY berisi satu baris, bukan satu objek. `data.remaining` pada array bernilai undefined
 *    dan pemeriksaan kuota diam-diam mati. Itulah alasan `Array.isArray(raw) ? raw[0] : raw`.
 * T: Kalau database tidak menjawab (hasil kosong), apakah pengguna diblokir?
 * J: Tidak di fungsi ini: `parseQuotaStatus` mengembalikan kuota bawaan 10, terpakai 0, allowed true
 *    (gagal terbuka). Namun kalau RPC mengembalikan `error`, ai-guard menolak 503 (gagal tertutup) SEBELUM
 *    fungsi ini dipanggil. Jadi hasil kosong hanya terjadi bila RPC sukses tetapi tanpa baris.
 * T: Apa bedanya `allowed` dan `remaining > 0`?
 * J: Bila database mengirim `allowed` boolean, nilai itu dipakai apa adanya. Bila tidak ada, `allowed` diturunkan
 *    dari `remaining > 0`.
 */

// Monthly AI-draft quota: how to read what the database functions get_quota_status / consume_monthly_apply
// return (database/rpc.sql is the source of truth for the columns).
//
// Salinan logika `parseQuotaStatus` di applify-smart-job-applications/supabase/functions/_shared/quota.ts,
// yang dipakai Edge Function generate-application. Backend adalah paket terpisah dan tidak mengimpor kode
// frontend, jadi file ini harus tetap sama dengan aslinya; tests/quota-status.test.ts memakai vektor uji yang
// sama dengan tests/quotaStatus.test.ts di frontend.
//
// Both functions are declared `returns table (...)`, so PostgREST sends an ARRAY with one row
// ({ allowed, used, limit_qty, remaining[, period] }), not an object. Reading `data.remaining` straight
// off the array gives undefined, which silently disables the quota check.

/**
 * Kuota bawaan (Free, 10 draf per bulan). Dipakai `parseQuotaStatus` sebagai nilai cadangan bila jawaban
 * database kosong atau kolom `limit_qty` tidak terbaca.
 * Kalau diubah: angka cadangan ikut berubah; batas yang benar-benar berlaku tetap datang dari database.
 */
export const DEFAULT_MONTHLY_QUOTA = 10

/**
 * Kuota draf AI bulanan per paket (keputusan 26 November 2026): Free 10, Pro 100. Salinan konstanta di
 * applify-smart-job-applications/supabase/functions/_shared/quota.ts. Batas yang berlaku adalah kolom
 * `subscriptions.monthly_quota`, diisi dari paket oleh trigger di
 * database/migrations/DRAFT_2026-11-26_pro_monthly_quota_100.sql. Konstanta ini bukan penegak batas.
 */
export const FREE_MONTHLY_QUOTA = 10
export const PRO_MONTHLY_QUOTA = 100  // Kuota bulanan paket Pro: 100 draf

/**
 * Kuota draf bulanan bawaan sebuah paket. Paket selain "pro" (termasuk kosong) dianggap Free.
 *
 * Parameter : `tier` nama paket (mis. nilai kolom subscriptions.ai_model_tier); `unknown` karena bisa null.
 * Kembali   : 100 untuk "pro" (huruf besar/kecil dan spasi tepi diabaikan), selain itu 10.
 * Langkah   : 1) pastikan string; 2) `trim()` dan `toLowerCase()`; 3) bandingkan dengan 'pro'.
 * Kalau diubah: menambah paket baru (mis. 'plus') tanpa cabang di sini membuat paket itu dihitung Free.
 */
export function monthlyQuotaForTier(tier: unknown): number {
  // Tier 'pro' (huruf kecil, spasi dibuang) mendapat 100; tier lain atau bukan teks mendapat 10.
  return typeof tier === 'string' && tier.trim().toLowerCase() === 'pro' ? PRO_MONTHLY_QUOTA : FREE_MONTHLY_QUOTA
}

/**
 * Bentuk hasil akhir yang dipakai ai-guard dan dikirim ke antarmuka sebagai `quota` pada galat 429.
 */
export interface QuotaSummary {
  /** Allowed drafts per month (subscriptions.daily_apply_quota is the column the database functions use). */
  // CATATAN penulis dokumentasi: komentar lama di atas menyebut kolom daily_apply_quota, sedangkan konstanta
  // PRO/FREE di atas menyebut kolom subscriptions.monthly_quota. Kedua kolom ada di database/schema.sql, dan
  // migrasi 2026-11-18_ai_draft_quota_backend.sql mencatat bahwa versi lama fungsi database memakai
  // daily_apply_quota. Komentar lama kemungkinan sudah usang (dugaan); kolom yang dipakai fungsi database di
  // production tergantung versi migrasi yang terpasang, bukan dari file ini.
  quota: number
  /** Jumlah draf yang sudah terpakai bulan ini. */
  used: number
  /** Sisa draf bulan ini (tidak pernah negatif). */
  remaining: number
  /** Apakah permintaan baru boleh lanjut (database yang memutuskan bila mengirim; kalau tidak, remaining > 0). */
  allowed: boolean
}

/**
 * Pembersih angka: ubah nilai mentah dari database menjadi bilangan bulat tidak negatif, atau `undefined`
 * bila tidak bisa dipakai.
 *
 * Parameter : `v` bisa number, string angka ("7"), null, dll. Kenapa string diterima: alasan pastinya tidak
 *             tercatat di kode; kemungkinan karena tipe numeric/bigint Postgres bisa tiba sebagai string (dugaan).
 * Kembali   : bilangan bulat >= 0 (pecahan dibulatkan ke bawah lewat `Math.floor`), atau `undefined`.
 * Langkah   : 1) string tidak kosong dikonversi `Number(v)`, nilai lain dibiarkan;
 *             2) lolos hanya bila bertipe number, terbatas (bukan NaN/Infinity), dan >= 0.
 * Kasus tepi : string kosong "" dan nilai negatif menjadi `undefined`, sehingga pemanggil memakai `??`
 *             untuk jatuh ke nilai cadangan.
 */
const count = (v: unknown): number | undefined => {
  // Teks angka yang tidak kosong diubah ke Number; nilai lain dipakai apa adanya.
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  // Hanya angka hingga yang tidak negatif yang diterima (dibulatkan ke bawah); selain itu undefined.
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

/**
 * Normalise a get_quota_status / consume_monthly_apply result (array of rows, one row, or empty).
 *
 * Tujuan    : jadikan jawaban mentah RPC (array 1 baris / objek / kosong) sebagai QuotaSummary.
 * Parameter : `raw` = `data` dari `supabase.rpc(...)`; bentuknya `unknown` karena tidak ada jaminan tipe.
 * Kembali   : QuotaSummary. Bila tidak ada baris sama sekali: kuota bawaan 10, terpakai 0, allowed true.
 * Langkah   : 1) ambil baris: `Array.isArray(raw) ? raw[0] : raw`. `row` bertipe `any` agar boleh baca
 *                properti bebas;
 *             2) bila bukan objek, kembalikan nilai bawaan;
 *             3) `quota` = kolom `limit_qty` (nama kolom hasil tabel RPC), atau `limit`, atau bawaan 10;
 *             4) `used` = kolom `used` atau 0;
 *             5) `remaining` = kolom `remaining`, atau dihitung `max(0, quota - used)`;
 *             6) `allowed` = boolean dari database bila ada, kalau tidak `remaining > 0`.
 * Efek samping: tidak ada (fungsi murni).
 * Kalau diubah: menghapus `Array.isArray` membuat `row.remaining` undefined untuk array, lalu kuota dianggap
 *             tak terbatas (celah ini yang dicegah komentar di bagian atas file).
 */
export function parseQuotaStatus(raw: unknown): QuotaSummary {
  // PostgREST mengirim larik satu baris untuk fungsi returns table: ambil elemen pertama; kalau sudah objek, pakai langsung.
  const row: any = Array.isArray(raw) ? raw[0] : raw
  // Tidak ada baris atau bukan objek: pakai kuota bawaan dan anggap boleh (allowed true), supaya kegagalan membaca tidak menutup fitur.
  if (!row || typeof row !== 'object') {
    // Kembalikan kuota bawaan 10, terpakai 0, sisa 10.
    return { quota: DEFAULT_MONTHLY_QUOTA, used: 0, remaining: DEFAULT_MONTHLY_QUOTA, allowed: true }
  }
  // `??` = ambil nilai kanan bila kiri undefined/null; rantai ini mencoba nama kolom satu per satu.
  const quota = count(row.limit_qty) ?? count(row.limit) ?? DEFAULT_MONTHLY_QUOTA
  // Jumlah terpakai (0 bila tak terbaca).
  const used = count(row.used) ?? 0
  // Sisa: dari kolom remaining, atau kuota dikurangi terpakai (tidak di bawah 0).
  const remaining = count(row.remaining) ?? Math.max(0, quota - used)
  // allowed: pakai nilai boolean dari database bila ada; kalau tidak, boleh bila sisa lebih dari 0.
  const allowed = typeof row.allowed === 'boolean' ? row.allowed : remaining > 0
  // Kembalikan ringkasan kuota.
  return { quota, used, remaining, allowed }
}
