-- USULAN MIGRASI (BELUM DIJALANKAN KE PRODUCTION)
-- Promosi dari backend/docs/DRAFT_2026-11-23_jobs_apply_channel.sql (sesuai Catatan 16 section 4.5).
--
-- Catatan:
--   - Backend dan frontend sudah bekerja tanpa kolom ini via klasifikasi runtime (`apply-channel.ts`).
--   - Jalankan hanya setelah review & persetujuan integrasi oleh agent utama / operator.

-- ----------------------------------------------------------------------------
-- RINGKASAN UNTUK SIDANG (komentar dokumentasi, ditambahkan 10 Desember 2026)
--
-- PERAN FILE
--   Usulan migrasi PostgreSQL (DRAFT): menambah tiga kolom opsional ke tabel `jobs`, yaitu `apply_channel` (jalur lamaran),
--   `resolved_apply_url` (URL formulir ATS yang pernah ditemukan), dan `apply_email` (email rekruter), ditambah satu indeks
--   parsial atas `apply_channel`. Tidak ada data yang dihapus atau diubah. Semua perintahnya aman dijalankan ulang.
--
-- POSISI DI ALUR APPLIFY
--   Applify memilih jalur lamaran untuk tiap lowongan: `public_ats` (formulir ATS publik, dikerjakan worker), `email_direct`
--   (kirim lewat Gmail), `auth_portal` (portal yang butuh login, dikerjakan ekstensi browser), dan `external_web` (situs
--   lain). Pemilihan itu dihitung saat berjalan oleh `resolveApplyChannel` di backend/services/apply-channel.ts (rute
--   GET /api/jobs/:id/channel) dengan padanan di applify-smart-job-applications/src/lib/applyChannel.ts. Empat nilai CHECK
--   di bawah sama persis dengan tipe `ApplyChannel` di backend. Kolom di berkas ini hanya dibaca kode bila ada (properti
--   opsional pada tipe lowongan). Dalam pencarian di backend, worker, dan frontend tidak ditemukan kode yang MENULIS
--   `jobs.apply_channel`, dan tidak ada kueri yang menyaring `jobs` dengan kolom ini. Yang ditulis kode adalah kolom
--   `approval_requests.apply_channel`: tabel lain, nilainya worker atau extension, dari draf migrasi lain.
--
-- STATUS DAN SALINAN
--   Judul berkas dan daftar status migrasi di database/PANDUAN-POSTGRES-UNTUK-PENGGUNA-MYSQL.md menyebut migrasi ini belum
--   dijalankan. Sebaliknya, komentar tabel `jobs` di database/schema.sql menyebut kolom ini sudah ada di production, dan
--   pernyataan create table jobs di schema.sql sendiri tidak memuat kolomnya. Berkas ini tidak mencatat apakah atau kapan
--   dijalankan, jadi kepastiannya harus dicek langsung di database (misalnya lewat information_schema.columns). Kode tetap
--   jalan di kedua kemungkinan, karena klasifikasi dihitung saat berjalan.
--   Berkas ini punya dua salinan yang isinya HARUS sama persis byte demi byte: database/migrations/ (versi kanonik menurut
--   tes) dan backend/docs/ (tempat draf ini ditulis lebih dulu; baris 2 berkas ini menyebut "Promosi dari backend/docs").
--   Tes backend/tests/gel7-cross-repo-contracts.test.ts (nomor 48.3) membandingkan keduanya dan dilewati bila folder database
--   tidak ada di samping backend. Ubah satu, salin ke yang lain. Backend dan database adalah dua repositori yang dideploy
--   sendiri-sendiri, jadi tidak ada satu tempat yang bisa diimpor bersama. Alasan pasti kenapa draf ini tidak dipindah
--   seluruhnya ke satu tempat tidak tercatat di berkas; kemungkinan karena ditulis bersama kode backend lalu dipromosikan.
--
-- ANALOGI LARAVEL
--   Setara migrasi `Schema::table('jobs', ...)` yang menambah tiga kolom `nullable()` dan satu `index()`. Dua bagian tidak
--   bisa ditulis dengan Schema builder Laravel dan biasanya memakai `DB::statement`: CHECK constraint (pengganti `enum()`
--   MySQL) dan indeks parsial (indeks dengan klausa WHERE). `ADD COLUMN IF NOT EXISTS` membuat migrasi aman diulang;
--   MySQL tidak punya klausa itu (MariaDB punya).
--
-- DAFTAR ISI
--   1. Kolom apply_channel (TEXT dengan CHECK empat nilai).
--   2. Kolom resolved_apply_url.
--   3. Kolom apply_email.
--   4. Indeks parsial idx_jobs_apply_channel.
--   5. Rollback (komentar di bagian bawah).
--
-- PERTANYAAN PENGUJI
--   T: Kenapa TEXT dengan CHECK, bukan ENUM?
--   J: Tabel lain di schema.sql memakai pola yang sama (contoh status ai_applications). CHECK menggantikan ENUM MySQL, dan
--      mengubah daftar nilai cukup dengan mengganti constraint tanpa mengubah tipe kolom. Alasan khusus untuk kolom ini tidak
--      tercatat di berkas; kemungkinan hanya mengikuti konvensi itu.
--   T: Kenapa semua kolom boleh kosong (NULL)?
--   J: Lowongan lama belum punya klasifikasi, dan klasifikasi bisa dihitung saat berjalan. NULL lolos CHECK, jadi baris
--      lama tetap sah dan tidak perlu diisi ulang.
--   T: Kenapa indeksnya parsial?
--   J: Klausa WHERE apply_channel IS NOT NULL membuat indeks hanya memuat baris yang sudah diklasifikasi, sehingga lebih
--      kecil. Perlu dicatat, tidak ada kueri yang memakai kolom ini sekarang, jadi indeks ini bersifat persiapan.
-- ----------------------------------------------------------------------------
-- Kolom 1: jalur lamaran. Tipe TEXT dengan CHECK ke empat nilai. NULL lolos CHECK, jadi lowongan yang belum diklasifikasi
-- tetap sah.
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS apply_channel TEXT
    -- Constraint tingkat kolom. PostgreSQL menamainya otomatis (jobs_apply_channel_check). Menambah jalur baru berarti membuang
    -- constraint ini lalu membuatnya lagi dengan daftar nilai yang baru.
    CHECK (apply_channel IN ('public_ats', 'email_direct', 'auth_portal', 'external_web'));

-- Kolom 2: URL formulir ATS yang pernah ditemukan. Backend hanya memakainya bila benar-benar URL ATS publik
-- (isPublicAtsUrl) dan sudah dibersihkan lebih dulu (sanitizeHttpUrl).
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS resolved_apply_url TEXT;

-- Kolom 3: email rekruter untuk jalur email_direct. Frontend memakainya hanya bila bentuknya valid; bila kosong, alamat dicari
-- di teks deskripsi lowongan. Catatan: schema.sql juga menyebut email lamaran dilewatkan lewat automation_queue.payload
-- (jsonb), bukan lewat kolom ini, jadi kolom ini opsional dan bukan satu-satunya jalur.
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS apply_email TEXT;

-- Indeks untuk menyaring lowongan per jalur lamaran. Dibuat parsial lewat klausa WHERE di bawah.
CREATE INDEX IF NOT EXISTS idx_jobs_apply_channel
  ON public.jobs (apply_channel)
  -- Syarat parsial: baris dengan apply_channel kosong tidak ikut diindeks.
  WHERE apply_channel IS NOT NULL;

-- Cara membatalkan, urutannya terbalik: buang indeks dulu, baru kolom. DROP COLUMN menghapus isi kolom secara permanen, jadi
-- cadangkan dulu bila kolomnya sudah terisi. Dua baris di bawah sengaja berupa komentar supaya tidak ikut jalan.
-- Rollback:
-- DROP INDEX IF EXISTS public.idx_jobs_apply_channel;
-- ALTER TABLE public.jobs DROP COLUMN IF EXISTS apply_email, DROP COLUMN IF EXISTS resolved_apply_url, DROP COLUMN IF EXISTS apply_channel;
