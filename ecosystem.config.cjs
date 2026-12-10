// Konfigurasi PM2 (pengelola proses Node.js) untuk menjalankan backend tanpa Docker; dipanggil dengan pm2 start ecosystem.config.cjs (lihat deploy.sh).
module.exports = {
  apps: [  // Daftar aplikasi yang dikelola PM2: hanya satu
    {
      name: 'applify-api',  // Nama proses di PM2
      script: './dist/api/index.js',  // Berkas yang dijalankan (hasil build di dist)
      instances: 'max', // Use all CPU cores
      exec_mode: 'cluster',  // Mode cluster: beberapa proses berbagi satu port
      // Variabel lingkungan bawaan proses.
      env: {
        NODE_ENV: 'production',  // Mode produksi
        PORT: 4000,  // Port server
      },
      // Variabel lingkungan bila dijalankan dengan opsi --env production.
      env_production: {
        NODE_ENV: 'production',  // Mode produksi
        PORT: 4000,  // Port server
      },
      log_file: './logs/combined.log',  // Berkas log gabungan
      out_file: './logs/out.log',  // Berkas log keluaran standar
      error_file: './logs/error.log',  // Berkas log galat
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',  // Format waktu di log
      merge_logs: true,  // Gabungkan log semua instance cluster ke satu berkas
      max_memory_restart: '1G',  // Mulai ulang bila memori proses melewati 1 GB
      restart_delay: 3000,  // Jeda 3 detik sebelum mulai ulang
      max_restarts: 5,  // Maksimum 5 kali mulai ulang berturut-turut
      min_uptime: '10s',  // Proses dianggap stabil bila hidup minimal 10 detik
      // Health monitoring
      listen_timeout: 8000,
      // Lebih besar daripada batas penutupan rapi (services/graceful-shutdown.ts, 25 detik): PM2 menunggu permintaan
      // AI yang sedang jalan selesai sebelum SIGKILL.
      kill_timeout: 30000,
      // Auto restart on failure
      autorestart: true,
      // wait_ready sengaja tidak dipakai: api/ tidak memanggil process.send('ready'), jadi PM2 akan menunggu listen_timeout lalu menganggapnya gagal.
      // Environment file
      env_file: '.env',
    },
  ],

  // Pemroses antrean (worker) bukan bagian dari backend: ia ada di ../worker (`node dist/worker.js`, Dockerfile sendiri).
  // Blok `deploy` PM2 dihapus karena hanya berisi placeholder. Deploy memakai Docker (Railway) atau skrip aws-*.sh.
}
