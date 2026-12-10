-- STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
-- USULAN MIGRASI (BELUM DIJALANKAN KE PRODUCTION)
--
-- Penanda kemajuan detail lowongan: jobs.detail_state (BL-005, BL-022).
--
-- Latar belakang: lowongan Dealls dan JobStreet dari hasil pencarian hanya berisi ringkasan (judul, perusahaan, kota, kadang tag
-- skill). Syarat dan deskripsi lengkapnya ada di halaman lowongan. Backend kini melengkapinya di latar sesudah pencarian
-- (services/job-detail-ingest.service.ts), dengan batas jumlah per pemindaian. Yang belum sempat dilengkapi, atau yang halamannya
-- tidak bisa dibaca, perlu tanda yang jelas supaya kartu /jobs bisa menulis "skor menunggu detail" alih-alih angka perkiraan atau "-".
--
-- Nilai:
--   NULL         tidak diketahui (baris lama, atau sumber yang detailnya tidak diambil server, mis. Glints dan ATS)
--   'pending'    halaman lowongan belum dibaca; skor di kartu masih perkiraan dari ringkasan
--   'complete'   halaman sudah dibaca dan semua yang tersedia sudah tersimpan (atau baris sudah lengkap sejak awal)
--   'unavailable' halaman tidak bisa dibaca (dihapus, tidak dikenali, situs tidak didukung); tidak dicoba otomatis lagi
--
-- Catatan:
--   - Kode backend aman sebelum dan sesudah migrasi ini. Penyimpanan hasil pencarian melepas kolom ini bila belum ada, dan
--     enrichJob hanya menulisnya bila kolom itu ikut terbaca di baris, lalu mengulang pembaruan isi bila cache masih menolak kolom.
--   - Tanpa DEFAULT dan tanpa mengisi baris lama: NULL berarti "frontend pakai aturan lama" (isThinDetail di src/lib/jobDetail.ts).
--   - Kebijakan RLS jobs berbasis baris, jadi kolom baru otomatis terbaca frontend lewat select("*").
--   - Jalankan hanya setelah review pemilik. Tidak mengubah data yang ada.

-- Langkah 1: tambah kolom penanda kemajuan detail ke tabel lowongan (jobs). Konteks: kartu /jobs perlu tahu apakah detail lowongan sudah dibaca dari halaman aslinya.
-- Padanan MySQL: ALTER TABLE jobs ADD COLUMN detail_state VARCHAR(255) NULL; (MySQL lama tidak punya IF NOT EXISTS untuk kolom, Postgres punya, jadi baris ini aman dijalankan berulang).
-- Padanan Laravel: $table->text('detail_state')->nullable(); di dalam Schema::table('jobs', ...).
alter table public.jobs add column if not exists detail_state text; -- tipe text, tanpa DEFAULT: baris lama otomatis NULL = "tidak diketahui"

-- Langkah 2: buang aturan lama (bila ada) supaya langkah 3 tidak bentrok nama saat migrasi diulang. Tanpa langkah ini, menjalankan dua kali akan error "constraint already exists".
-- Padanan MySQL: ALTER TABLE jobs DROP CHECK jobs_detail_state_check; (MySQL 8.0.16 ke atas).
alter table public.jobs drop constraint if exists jobs_detail_state_check; -- aman bila aturannya belum pernah dibuat
-- Langkah 3: pasang aturan CHECK yang membatasi isi kolom ke empat keadaan yang sudah dijelaskan di atas (NULL, pending, complete, unavailable), mengikuti langkah 1 dan 2.
-- Padanan MySQL: ALTER TABLE jobs ADD CONSTRAINT jobs_detail_state_check CHECK (detail_state IS NULL OR detail_state IN ('pending','complete','unavailable')); atau tipe ENUM.
-- Kalau diubah: bila nilai baru ingin dipakai (mis. 'failed'), nilai itu harus ditambahkan di daftar ini, kalau tidak INSERT/UPDATE ditolak error 23514.
alter table public.jobs -- tabel tujuan: jobs di skema public
  add constraint jobs_detail_state_check -- nama aturan, dipakai langkah 2 untuk dibuang saat migrasi diulang
  check (detail_state is null or detail_state in ('pending', 'complete', 'unavailable')); -- NULL boleh, selain itu harus salah satu dari tiga nilai

-- Langkah 4: simpan penjelasan kolom di katalog database supaya terlihat di alat admin (Supabase Studio).
-- Padanan MySQL: ALTER TABLE jobs MODIFY detail_state VARCHAR(255) NULL COMMENT '...'; (di MySQL komentar kolom ditulis di definisi kolom).
comment on column public.jobs.detail_state is -- kolom yang diberi keterangan
  'Kemajuan detail lowongan dari halaman asli: pending, complete, unavailable; NULL = tidak diketahui (BL-005).'; -- teks keterangan kolom (string SQL); titik koma menutup perintah COMMENT ON
