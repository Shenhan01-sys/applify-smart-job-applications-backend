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

alter table public.jobs add column if not exists detail_state text;

alter table public.jobs drop constraint if exists jobs_detail_state_check;
alter table public.jobs
  add constraint jobs_detail_state_check
  check (detail_state is null or detail_state in ('pending', 'complete', 'unavailable'));

comment on column public.jobs.detail_state is
  'Kemajuan detail lowongan dari halaman asli: pending, complete, unavailable; NULL = tidak diketahui (BL-005).';
