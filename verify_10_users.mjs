#!/usr/bin/env node
// ============================================================================
// Applify — Verify 10 Dummy Users (UAT)
// ============================================================================
// Membaca 10 user dari Supabase dan menampilkan ringkasan data lengkap:
// profiles, work_experiences, education, user_skills, automation_settings,
// subscriptions.
// ============================================================================

// Skrip bantu UAT, bukan bagian aplikasi di production. Hanya membaca data.
// Impor pembuat klien Supabase.
import { createClient } from "@supabase/supabase-js";

// Alamat proyek Supabase dari env.
const SUPABASE_URL = process.env.SUPABASE_URL;
// Kunci service role dari env.
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Tanpa salah satunya:
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  // Cetak petunjuk.
  console.error("Set SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY dulu.");
  // Keluar dengan kode 1.
  process.exit(1);
}

// Klien admin tanpa sesi tersimpan.
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// verify: periksa 10 pengguna dummy.
async function verify() {
  // Penampung hasil.
  const results = [];
  // Untuk pengguna ke-1 sampai ke-10:
  for (let i = 1; i <= 10; i++) {
    // Email urut: user001@example.com dan seterusnya.
    const email = `user${String(i).padStart(3, '0')}@example.com`;
    // Ambil pengguna Auth lewat admin API.
    const { data: authUsers } = await admin.auth.admin.listUsers({ 
      page: 1,  // Halaman 1
      perPage: 1000,  // Maksimum 1000 pengguna
      email: email  // Filter email (dugaan: tidak dikenali, jadi disaring lagi di bawah)
    });
    // Saring pengguna dengan email persis.
    const authUser = authUsers?.users?.find(u => u.email === email);
    // Tidak ditemukan:
    if (!authUser) {
      // Cetak pesan.
      console.log(`\n❌ ${email} — TIDAK DITEMUKAN di Auth`);
      // Lanjut ke pengguna berikutnya.
      continue;
    }

    // Id pengguna.
    const userId = authUser.id;

    // Ambil delapan data sekaligus secara paralel (Promise.all), urutan hasil sesuai urutan di bawah.
    const [
      profileRes,  // Profil
      workRes,  // Pengalaman kerja
      eduRes,  // Pendidikan
      skillsRes,  // Skill
      settingsRes,  // Pengaturan otomasi
      subRes,  // Langganan
      appsRes,  // Jumlah lamaran AI
      approvalRes  // Jumlah permintaan persetujuan
    ] = await Promise.all([
      admin.from("profiles").select("*").eq("id", userId).single(),  // Padanan SQL: SELECT * FROM profiles WHERE id = :id (satu baris)
      admin.from("work_experiences").select("*").eq("user_id", userId),  // SELECT * FROM work_experiences WHERE user_id = :id
      admin.from("education").select("*").eq("user_id", userId),  // SELECT * FROM education WHERE user_id = :id
      admin.from("user_skills").select("*").eq("user_id", userId),  // SELECT * FROM user_skills WHERE user_id = :id
      admin.from("user_automation_settings").select("*").eq("user_id", userId).single(),  // SELECT * FROM user_automation_settings WHERE user_id = :id (satu baris)
      admin.from("subscriptions").select("*").eq("user_id", userId).single(),  // SELECT * FROM subscriptions WHERE user_id = :id (satu baris)
      admin.from("ai_applications").select("*", { count: "exact", head: true }).eq("user_id", userId),  // SELECT COUNT(*) FROM ai_applications WHERE user_id = :id (hanya hitung)
      admin.from("approval_requests").select("*", { count: "exact", head: true }).eq("user_id", userId),  // SELECT COUNT(*) FROM approval_requests WHERE user_id = :id (hanya hitung)
    ]);

    const profile = profileRes.data;  // Profil
    const work = workRes.data || [];  // Pengalaman (kosong bila null)
    const edu = eduRes.data || [];  // Pendidikan
    const skills = skillsRes.data || [];  // Skill
    const settings = settingsRes.data;  // Pengaturan
    const sub = subRes.data;  // Langganan

    // Simpan ringkasan pengguna ini.
    results.push({
      email,  // Email
      userId,  // Id
      profile,  // Profil
      workCount: work.length,  // Jumlah pengalaman
      eduCount: edu.length,  // Jumlah pendidikan
      skillsCount: skills.length,  // Jumlah skill
      skills: skills.map(s => s.name).join(", "),  // Nama skill digabung dengan koma
      settings,  // Pengaturan
      sub,  // Langganan
      aiAppCount: appsRes.count || 0,  // Jumlah lamaran AI
      approvalCount: approvalRes.count || 0,  // Jumlah persetujuan
    });
  }

  // Cetak judul.
  console.log("\n=== VERIFIKASI 10 DUMMY USERS ===\n");
  // Untuk tiap hasil:
  for (const r of results) {
    console.log(`📧 ${r.email}`);  // Email
    console.log(`   ID: ${r.userId}`);  // Id
    console.log(`   Profile: ${r.profile?.current_title || 'N/A'} | ${r.profile?.industry || 'N/A'}`);  // Jabatan dan industri
    console.log(`   Skills (${r.skillsCount}): ${r.skills || 'N/A'}`);  // Skill
    console.log(`   Work experiences: ${r.workCount} | Education: ${r.eduCount}`);  // Jumlah pengalaman dan pendidikan
    console.log(`   Automation settings: pause=${r.settings?.pause_before_submit} | model=${r.settings?.ai_model}`);  // Pengaturan otomasi
    console.log(`   Subscription: ${r.sub?.plan_name || 'N/A'} (${r.sub?.status || 'N/A'})`);  // Langganan
    console.log(`   Applications: ${r.aiAppCount} | Approval requests: ${r.approvalCount}`);  // Jumlah lamaran dan persetujuan
    console.log("");  // Baris kosong
  }

  // Summary
  const totalSkills = results.reduce((sum, r) => sum + r.skillsCount, 0);
  const totalWork = results.reduce((sum, r) => sum + r.workCount, 0);  // Total pengalaman kerja
  const totalEdu = results.reduce((sum, r) => sum + r.eduCount, 0);  // Total pendidikan
  console.log("=== SUMMARY ===");  // Judul ringkasan
  console.log(`Total users verified: ${results.length}`);  // Jumlah pengguna yang diperiksa
  console.log(`Total skills: ${totalSkills} (avg ${(totalSkills / results.length).toFixed(1)} per user)`);  // Total skill dan rata-rata per pengguna
  console.log(`Total work experiences: ${totalWork} (avg ${(totalWork / results.length).toFixed(1)} per user)`);  // Total pengalaman dan rata-rata per pengguna
  console.log(`Total education: ${totalEdu} (avg ${(totalEdu / results.length).toFixed(1)} per user)`);  // Total pendidikan dan rata-rata per pengguna
}

// Jalankan verify(); galat dicetak dan keluar dengan kode 1.
verify().catch(e => { console.error(e); process.exit(1); });
