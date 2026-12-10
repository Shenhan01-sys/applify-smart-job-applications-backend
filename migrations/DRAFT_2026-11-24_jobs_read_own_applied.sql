-- USULAN MIGRASI (BELUM DIJALANKAN KE PRODUCTION)
--
-- Pengguna boleh membaca lowongan yang menjadi tujuan lamarannya sendiri, walau lowongannya sudah tidak aktif.
--
-- Latar belakang (uji E2E 24 November 2026): kartu Lamaran Saya bertuliskan "Lowongan" dan "Perusahaan" untuk lamaran
-- yang sudah terkirim. Penyebabnya kebijakan RLS tabel jobs satu-satunya adalah
--   "Anyone can read active jobs"  FOR SELECT USING (status = 'active')
-- sehingga lamaran ke lowongan berstatus 'closed' (1 baris di production, 24 November 2026) kembali dari
-- select("*, jobs(*)") dengan jobs = null. Frontend sudah menampilkan "Lowongan tanpa judul" sebagai cadangan
-- (src/lib/applicationCards.ts jobDisplay). Kebijakan ini membuat judul dan perusahaan aslinya kembali tampil.
--
-- Kebijakan RLS bersifat OR: yang ini menambah akses, tidak mengurangi kebijakan active yang sudah ada.
-- Hanya baris jobs yang punya ai_applications milik pengguna itu sendiri yang terbuka.
--
-- Catatan:
--   - Jalankan hanya setelah review pemilik. Tidak mengubah data.
--   - Subquery memakai indeks ai_applications_user_idx (user_id); tabelnya kecil.

-- ----------------------------------------------------------------------------
-- RINGKASAN UNTUK SIDANG (komentar dokumentasi, ditambahkan 10 Desember 2026)
--
-- PERAN FILE
--   Usulan migrasi satu policy RLS (Row Level Security): pengguna yang sudah login boleh MEMBACA baris tabel `jobs` yang
--   menjadi tujuan lamarannya sendiri, yaitu ada baris `ai_applications` dengan job_id = jobs.id dan user_id = auth.uid(),
--   walau lowongannya sudah tidak aktif. Policy ini menambah akses dan tidak mengurangi akses yang sudah ada. Tidak ada data
--   yang diubah.
--
-- POSISI DI ALUR APPLIFY
--   Frontend membaca lamaran dengan `select("*, jobs(*)")` di applify-smart-job-applications/src/services/
--   aiApplicationService.ts (getApplications): satu permintaan REST ke Supabase yang membawa JWT pengguna, jadi RLS tabel
--   `jobs` berlaku. Bila lowongan tidak lolos policy, `jobs` kembali null dan kartu di halaman Lamaran Saya
--   (src/routes/applications.tsx) memakai teks cadangan "Lowongan tanpa judul" dari `jobDisplay` di src/lib/applicationCards.ts.
--   Policy di berkas ini dimaksudkan agar judul dan perusahaan aslinya kembali tampil. Tes backend/tests/
--   draft-sql-one-active-per-job.test.ts memeriksa bentuk policy ini (hanya SELECT, hanya lowongan yang dilamar pengguna
--   sendiri, tidak membuang policy lain, dan bisa dijalankan ulang).
--
-- STATUS DAN SALINAN
--   Judul berkas dan daftar status di database/PANDUAN-POSTGRES-UNTUK-PENGGUNA-MYSQL.md menyebut migrasi ini belum dijalankan,
--   dan berkas ini tidak mencatat eksekusinya. Ada perkembangan sesudah draf ini ditulis. Draf 26 November (private_offportal_jobs)
--   mengganti policy baca `jobs` menjadi `jobs_select_public_or_own`, yang menyaring berdasarkan kolom visibility dan tidak
--   lagi berdasarkan status. Draf rls_followup_after_hardening lalu membuang "Anyone can read active jobs" dan menyebut policy
--   di berkas ini dengan namanya sebagai jalur baca lowongan yang pernah dilamar. Akibatnya uraian "satu-satunya kebijakan" di
--   latar belakang di atas menggambarkan keadaan 24 November, bukan keadaan sesudah 26 November. Apakah policy ini masih
--   dibutuhkan untuk lowongan publik yang sudah closed tidak tercatat di berkas; kemungkinan sudah tertutup oleh policy
--   visibility, jadi perlu dicek langsung di database (daftar policy ada di pg_policy).
--   Berkas ini punya dua salinan yang isinya HARUS sama persis byte demi byte: database/migrations/ (versi kanonik menurut
--   tes) dan backend/migrations/. Tes backend/tests/gel7-cross-repo-contracts.test.ts (nomor 48.3) membandingkan keduanya dan
--   dilewati bila folder database tidak ada di samping backend. Ubah satu, salin ke yang lain. Backend dan database adalah dua
--   repositori yang dideploy sendiri-sendiri, jadi tidak ada satu tempat yang bisa diimpor bersama. Alasan pasti kenapa
--   salinan di backend dipertahankan tidak tercatat di berkas; kemungkinan karena draf ditulis bersama kode backend.
--   Tes draft-sql-one-active-per-job.test.ts hanya membaca salinan di backend/migrations/ dan hanya menganggap baris yang
--   diawali dua tanda minus sebagai komentar, jadi komentar harus berupa baris utuh, bukan di ujung baris kode.
--
-- ANALOGI LARAVEL
--   Setara `JobPolicy::view(User $user, Job $job)` yang mengembalikan true bila `$user->applications()->where('job_id',
--   $job->id)->exists()`. Beda pentingnya: Policy Laravel dijalankan oleh aplikasi, sedangkan RLS dijalankan oleh DATABASE
--   pada setiap kueri, termasuk kueri yang dikirim browser langsung ke Supabase lewat REST. MySQL tidak punya RLS.
--
-- DAFTAR ISI
--   1. DROP POLICY IF EXISTS (supaya aman diulang).
--   2. CREATE POLICY: FOR SELECT, TO authenticated, USING (EXISTS ...).
--   3. Rollback.
--
-- PERTANYAAN PENGUJI
--   T: Kenapa policy ini tidak mengganti policy "Anyone can read active jobs"?
--   J: Policy permisif pada satu tabel digabung dengan OR. Policy ini hanya menambah akses, sedangkan policy lama tetap
--      melayani lowongan aktif. Dengan begitu tidak ada akses yang tercabut.
--   T: Kenapa hanya SELECT dan hanya role authenticated?
--   J: Pengguna hanya perlu membaca. Menulis lowongan dikerjakan backend dan worker lewat service_role. Role authenticated
--      dipilih karena auth.uid() hanya bermakna untuk pengguna yang sudah login; tamu (anon) tidak punya id.
--   T: Apakah pengguna bisa membaca lowongan yang dilamar orang lain?
--   J: Tidak. Subquery EXISTS hanya menghitung baris ai_applications dengan user_id = auth.uid(), yaitu milik pengguna itu.
--   T: Kenapa ada DROP POLICY sebelum CREATE POLICY?
--   J: CREATE POLICY tidak punya klausa IF NOT EXISTS. Tanpa DROP lebih dulu, menjalankan ulang berkas ini gagal karena nama
--      policy sudah dipakai.
--   T: Apakah ada beban kinerja?
--   J: Subquery dievaluasi untuk baris jobs yang dibaca. Header berkas menyebut ia memakai indeks ai_applications_user_idx
--      (user_id) dan tabelnya kecil. Angka kinerja nyata tidak diukur di berkas ini.
-- ----------------------------------------------------------------------------
-- Hapus dulu bila sudah ada, supaya berkas bisa dijalankan ulang. Perintah ini hanya membuang policy bernama ini, tidak
-- menyentuh policy lain di tabel jobs.
drop policy if exists "Users can read jobs they applied to" on public.jobs;

-- Nama policy ini juga dipakai draf rls_followup_after_hardening untuk merujuknya.
create policy "Users can read jobs they applied to"
  on public.jobs
  -- Hanya SELECT: policy ini tidak memberi hak tulis apa pun.
  for select
  -- Hanya role authenticated, yaitu pengguna yang sudah login. Tamu (anon) tidak punya auth.uid().
  to authenticated
  -- USING menentukan baris mana yang boleh DILIHAT. Bisa dibayangkan sebagai WHERE tersembunyi yang ditambahkan database pada
  -- setiap SELECT ke tabel jobs.
  using (
    -- EXISTS benar bila subquery di bawahnya menghasilkan paling sedikit satu baris.
    exists (
      -- Isi kolom tidak penting; EXISTS hanya memeriksa ada atau tidaknya baris.
      select 1
      from public.ai_applications a
      -- Lamaran yang menunjuk ke lowongan yang sedang diperiksa policy (jobs.id adalah baris jobs yang sedang diuji).
      where a.job_id = jobs.id
        -- Dan lamaran itu milik pengguna yang sedang login. auth.uid() adalah fungsi Supabase yang membaca id pengguna dari JWT
        -- permintaan.
        and a.user_id = auth.uid()
    )
  );

-- Cara membatalkan: buang policy ini. Lowongan lain tetap terbaca lewat policy yang sudah ada, dan lowongan yang hanya
-- terbaca karena policy ini kembali tidak terbaca (jobs null di kartu Lamaran Saya).
-- Rollback:
-- drop policy if exists "Users can read jobs they applied to" on public.jobs;
