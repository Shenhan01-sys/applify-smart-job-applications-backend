#!/usr/bin/env node
// Applify - delete one demo auth user by email (read config from env). Usage: node delete_demo_user.mjs user001@example.com
// Skrip bantu UAT, bukan bagian aplikasi di production. PERINGATAN: menghapus satu pengguna Auth dengan email yang diberikan.
import { createClient } from "@supabase/supabase-js";

// Email target dari argumen pertama; bawaan user001@example.com.
const email = process.argv[2] || "user001@example.com";
// Klien admin Supabase (kunci service role dari env).
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});
// Ambil sampai 1000 pengguna Auth.
const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
// Galat: cetak pesan dan keluar dengan kode 1.
if (error) { console.error("listUsers error:", error.message); process.exit(1); }
// Cari pengguna dengan email itu.
const u = (data.users || []).find((x) => x.email === email);
// Tidak ditemukan: cetak lalu keluar dengan kode 0 (bukan galat).
if (!u) { console.log("not found:", email); process.exit(0); }
// Hapus pengguna dari Supabase Auth lewat admin API; tidak dapat dibatalkan.
const { error: de } = await admin.auth.admin.deleteUser(u.id);
// Cetak hasil: pesan galat atau konfirmasi penghapusan.
console.log(de ? "delete error: " + de.message : "deleted " + email + " (id " + u.id + ")");
