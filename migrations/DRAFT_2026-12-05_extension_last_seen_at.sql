-- STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts, worker tests/extension-fallback.test.ts) | E2E BELUM
-- USULAN MIGRASI (BELUM DIJALANKAN KE PRODUCTION)
--
-- Sinyal kehadiran Ekstensi Browser: user_automation_settings.extension_last_seen_at (REQ-056).
--
-- Latar belakang: bila agen server (worker) gagal mengerjakan lamaran yang sudah disetujui, Applify mengalihkannya ke Ekstensi Browser
-- selama ekstensi pengguna tersambung, tanpa bertanya lagi (persetujuan awal sudah izin). Server belum punya cara tahu apakah ekstensi
-- pengguna sedang hidup: token ekstensi tanpa status dan klaim antrean tidak menulis apa pun. Kolom ini diisi `POST /api/extension/jobs/claim`
-- (polling ekstensi tiap menit) dan heartbeat, paling sering sekali per 30 detik per pengguna (services/extension-presence.ts).
-- Worker membacanya: terlihat dalam 180 detik = tersambung (worker/src/lib/extensionFallback.ts).
--
-- Mengapa user_automation_settings: satu baris per pengguna, sudah dibaca worker di handler apply (select "*"), jadi tidak ada tabel atau
-- query tambahan di jalur worker. Tidak dipilih profiles karena tabel itu dibaca banyak jalur lain dan ditulis lewat RLS pengguna.
--
-- Catatan:
--   - Kode backend dan worker aman sebelum dan sesudah migrasi: kolom belum ada (42703 / PGRST204) tidak pernah menggagalkan klaim atau
--     heartbeat, dan worker menganggap ekstensi tidak tersambung (kartu tetap menawarkan "Lanjutkan di ekstensi").
--   - Tanpa DEFAULT dan tanpa mengisi baris lama: NULL = belum pernah terlihat.
--   - Kebijakan RLS user_automation_settings berbasis baris (pemilik), jadi pengguna bisa membaca kolomnya sendiri lewat select("*").
--   - Jalankan hanya setelah review pemilik. Tidak mengubah data yang ada. Cache skema PostgREST perlu dimuat ulang
--     (NOTIFY pgrst, 'reload schema') agar kolom langsung terlihat.

-- Langkah 1: tambah kolom "terakhir terlihat" untuk Ekstensi Browser pada tabel pengaturan otomasi (satu baris per pengguna).
-- Cara pakai: backend mengisi kolom ini saat ekstensi polling klaim atau heartbeat; worker membacanya (terlihat dalam 180 detik = tersambung) untuk memutuskan peralihan otomatis.
-- Padanan MySQL: ALTER TABLE user_automation_settings ADD COLUMN extension_last_seen_at TIMESTAMP NULL; (Postgres timestamptz = waktu lengkap dengan zona waktu).
-- Padanan Laravel: $table->timestampTz('extension_last_seen_at')->nullable(); di Schema::table.
-- Kalau diubah: bila kolom ini dihapus atau diganti nama, backend dan worker tetap aman (error kolom tidak ada diabaikan), tetapi worker menganggap ekstensi tidak pernah tersambung.
alter table public.user_automation_settings add column if not exists extension_last_seen_at timestamptz; -- tanpa DEFAULT: NULL = belum pernah terlihat; IF NOT EXISTS membuat baris ini aman diulang

-- Langkah 2: simpan keterangan kolom di katalog database (muncul di Supabase Studio).
-- Padanan MySQL: ALTER TABLE ... MODIFY extension_last_seen_at TIMESTAMP NULL COMMENT '...'; (komentar kolom MySQL ditulis di definisi kolom).
comment on column public.user_automation_settings.extension_last_seen_at is -- kolom yang diberi keterangan
  'Terakhir kali Ekstensi Browser pengguna terlihat (claim atau heartbeat antrean); dibatasi tulis 30 detik. Dibaca worker untuk peralihan otomatis (REQ-056).'; -- teks keterangan kolom (string SQL); titik koma menutup perintah COMMENT ON
