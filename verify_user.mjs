#!/usr/bin/env node
// Applify - verify a demo user's subscription row source.
// Skrip bantu UAT, bukan bagian aplikasi di production. Hanya membaca.
import { createClient } from "@supabase/supabase-js";

// Email pengguna dari argumen pertama; bawaan user001@example.com.
const email = process.argv[2] || "user001@example.com";
// Klien admin Supabase (kunci service role dari env).
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});

// Ambil sampai 1000 pengguna Auth.
const { data: lu } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
// Cari pengguna dengan email itu.
const au = (lu.users || []).find((x) => x.email === email);
// Tidak ditemukan: cetak ke stderr dan keluar dengan kode 1.
if (!au) { console.error("not found:", email); process.exit(1); }

// Padanan SQL: SELECT * FROM subscriptions WHERE user_id = :id LIMIT 1.
const { data: sub, error } = await admin.from("subscriptions").select("*").eq("user_id", au.id).maybeSingle();
// Cetak baris langganan sebagai JSON rapi, atau pesan galat.
console.log("subscription for", email, ":", error ? "ERR " + error.message : JSON.stringify(sub, null, 2));
