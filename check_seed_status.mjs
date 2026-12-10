#!/usr/bin/env node
// Applify — Check seed status (read-only). Loads env from backend/.env via caller,
// connects to Supabase Admin API, counts auth users + demo users.
// Skrip bantu UAT, bukan bagian aplikasi di production. Hanya membaca.
import { createClient } from "@supabase/supabase-js";

// Alamat proyek Supabase dari variabel lingkungan.
const url = process.env.SUPABASE_URL;
// Kunci service role dari variabel lingkungan.
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Tanpa salah satunya, cetak pesan dan hentikan dengan kode keluar 1.
if (!url || !key) { console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY"); process.exit(1); }

// Klien admin tanpa sesi tersimpan.
const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

// Ambil sampai 1000 pengguna Auth lewat admin API.
const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
// Galat: cetak pesan dan keluar dengan kode 1.
if (error) { console.error("listUsers error:", error.message); process.exit(1); }

// Daftar pengguna.
const users = data.users || [];
// Pengguna demo berformat tiga digit@example.com (variabel ini tidak dipakai di bawah).
const demo = users.filter((u) => u.email && /^\d{3}@example\.com$/.test(u.email.split("@")[0])) ;
// Semua pengguna berdomain @example.com.
const demoMail = users.filter((u) => u.email && u.email.endsWith("@example.com"));

// Cetak total pengguna Auth.
console.log("total auth users:", users.length);
// Cetak jumlah pengguna @example.com.
console.log("users with @example.com domain:", demoMail.length);
// Bila ada:
if (demoMail.length > 0) {
  // Ambil delapan email pertama.
  const emails = demoMail.map((u) => u.email).slice(0, 8);
  // Cetak sebagai contoh.
  console.log("sample:", emails.join(", "));
}
