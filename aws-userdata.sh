#!/bin/bash
# Skrip bantu: ditempel sebagai User Data EC2 agar mesin menyiapkan dirinya sendiri saat pertama menyala. Bukan bagian aplikasi yang berjalan di production.
# Applify Backend - Complete Bootstrap & Deploy Script
# All-in-one: Install dependencies, setup environment, deploy application
# For Ubuntu 24.04 LTS on AWS EC2

set -e  # Hentikan skrip bila ada perintah yang gagal

LOG_FILE="/var/log/applify-setup.log"  # Lokasi berkas log setup
exec > >(tee -a "$LOG_FILE") 2>&1  # Salin semua keluaran (stdout dan stderr) ke layar dan ke berkas log lewat tee

echo "🚀 Applify Backend Setup - $(date)"  # Cetak judul beserta waktu mulai

# ============================================================
# PHASE 1: SYSTEM SETUP
# ============================================================
echo ""  # Baris kosong
echo "📦 Phase 1: System Setup"  # Judul fase 1
echo "========================"  # Garis di bawah judul

# Update system
apt-get update -y  # Segarkan daftar paket
apt-get upgrade -y  # Perbarui paket yang sudah terpasang

# Install core dependencies
# Pasang paket inti sekaligus: Docker, git, curl, wget, htop, editor, Nginx, certbot (sertifikat TLS), dan Chromium untuk Playwright.
apt-get install -y \
    docker.io \
    docker-compose \
    git \
    curl \
    wget \
    htop \
    nano \
    vim \
    nginx \
    certbot \
    python3-certbot-nginx \
    chromium-browser \
    chromium-chromedriver

# Start Docker
systemctl enable docker  # Aktifkan Docker saat boot
systemctl start docker  # Jalankan Docker sekarang
usermod -aG docker ubuntu  # Beri user ubuntu hak memakai Docker

# Install Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -  # Unduh skrip pemasang Node.js 22 dari NodeSource lalu jalankan
apt-get install -y nodejs  # Pasang Node.js

# Install PM2 globally
npm install -g pm2  # Pasang PM2 secara global

# Setup swap (2GB for safety)
fallocate -l 2G /swapfile  # Buat berkas swap 2 GB
chmod 600 /swapfile  # Batasi izin: hanya root
mkswap /swapfile  # Format berkas sebagai swap
swapon /swapfile  # Aktifkan swap sekarang
# Daftarkan swap di fstab hanya bila belum ada, supaya tidak ada baris ganda.
if ! grep -q '/swapfile' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' >> /etc/fstab  # Tambahkan baris swap ke fstab
fi

# Optimize system for containers
sysctl -w vm.max_map_count=262144  # Naikkan batas peta memori virtual sekarang
echo 'vm.max_map_count=262144' >> /etc/sysctl.conf  # Simpan agar permanen

# ============================================================
# PHASE 2: APPLICATION SETUP
# ============================================================
echo ""  # Baris kosong
echo "📥 Phase 2: Application Setup"  # Judul fase 2
echo "=============================="  # Garis di bawah judul

# Create app directory
mkdir -p /var/www/applify  # Buat folder aplikasi
chown ubuntu:ubuntu /var/www/applify  # Serahkan kepemilikan ke user ubuntu

# Clone repository
su - ubuntu -c 'cd /var/www/applify && git clone https://github.com/Shenhan01-sys/applify-smart-job-applications.git'  # Clone repositori sebagai user ubuntu

# Setup environment file (J5-03: batasi izin berkas rahasia hanya pemilik 0600)
umask 077  # Berkas baru hanya bisa dibaca pemiliknya (umask 077)
# Tulis templat .env lewat heredoc; baris di dalam heredoc adalah isi berkas, bukan perintah, jadi tidak diberi komentar.
cat > /var/www/applify/applify-smart-job-applications/project/backend/.env << 'ENVEOF'
# Database
SUPABASE_URL=https://dreexbadvlxufkrvvwrq.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key-here

# Server
PORT=4000
FRONTEND_URL=http://localhost:3000

# Security - CHANGE THIS!
SESSION_ENCRYPTION_KEY=your-32-character-encryption-key-here!!

# AI (Optional but recommended)
OPENROUTER_API_KEY=sk-or-v1-your-key-here

# Queue
REDIS_URL=redis://localhost:6379

# Optional: Tracing
LANGFUSE_PUBLIC_KEY=
LANGFUSE_SECRET_KEY=
LANGFUSE_BASE_URL=https://cloud.langfuse.com
ENVEOF

chown ubuntu:ubuntu /var/www/applify/applify-smart-job-applications/project/backend/.env  # Serahkan .env ke user ubuntu
chmod 600 /var/www/applify/applify-smart-job-applications/project/backend/.env  # Hanya pemilik boleh membaca dan menulis

# ============================================================
# PHASE 3: INSTALL & BUILD
# ============================================================
echo ""  # Baris kosong
echo "🔨 Phase 3: Install & Build"  # Judul fase 3
echo "============================="  # Garis di bawah judul

cd /var/www/applify/applify-smart-job-applications/project/backend  # Masuk ke folder backend

# Install dependencies
su - ubuntu -c 'cd /var/www/applify/applify-smart-job-applications/project/backend && npm install'  # Pasang dependency npm sebagai user ubuntu

# Build TypeScript
su - ubuntu -c 'cd /var/www/applify/applify-smart-job-applications/project/backend && npm run build'  # Kompilasi TypeScript ke dist

# ============================================================
# PHASE 4: DEPLOY WITH DOCKER COMPOSE
# ============================================================
echo ""  # Baris kosong
echo "🐳 Phase 4: Deploy with Docker Compose"  # Judul fase 4
echo "========================================"  # Garis di bawah judul

cd /var/www/applify/applify-smart-job-applications/project/backend  # Masuk ke folder backend

# Start services
docker-compose up -d  # Jalankan layanan lewat Docker Compose di latar belakang

# Wait for services to start
sleep 10  # Tunggu 10 detik agar layanan siap

# ============================================================
# PHASE 5: SETUP AUTO-START
# ============================================================
echo ""  # Baris kosong
echo "🔄 Phase 5: Setup Auto-Start"  # Judul fase 5
echo "============================="  # Garis di bawah judul

# Create systemd service for Docker Compose
# Tulis unit systemd supaya Compose menyala otomatis saat boot; isinya adalah teks berkas, bukan perintah.
cat > /etc/systemd/system/applify.service << 'SERVICEEOF'
[Unit]
Description=Applify Backend
Requires=docker.service
After=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/var/www/applify/applify-smart-job-applications/project/backend
ExecStart=/usr/bin/docker-compose up -d
ExecStop=/usr/bin/docker-compose down
User=ubuntu

[Install]
WantedBy=multi-user.target
SERVICEEOF

systemctl daemon-reload  # Muat ulang konfigurasi systemd
systemctl enable applify  # Aktifkan layanan applify saat boot

# Setup Nginx
# Tulis konfigurasi Nginx lewat heredoc: semua permintaan di port 80 diteruskan ke backend di port 4000.
cat > /etc/nginx/sites-available/applify << 'NGINXEEOF'
server {
    listen 80;
    server_name _;

    location / {
        proxy_pass http://localhost:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
NGINXEEOF

ln -sf /etc/nginx/sites-available/applify /etc/nginx/sites-enabled/  # Aktifkan situs applify (symlink ke sites-enabled)
rm -f /etc/nginx/sites-enabled/default  # Hapus situs bawaan Nginx
nginx -t  # Uji sintaks konfigurasi Nginx
systemctl restart nginx  # Muat ulang Nginx
systemctl enable nginx  # Aktifkan Nginx saat boot

# ============================================================
# PHASE 6: HEALTH CHECK
# ============================================================
echo ""  # Baris kosong
echo "🏥 Phase 6: Health Check"  # Judul fase 6
echo "========================"  # Garis di bawah judul

sleep 5  # Tunggu 5 detik agar backend siap

# Test health endpoint
# Panggil endpoint kesehatan; curl -f gagal bila respons bukan sukses.
if curl -f http://localhost:4000/health; then
    echo "✅ Health check PASSED"  # Pesan lolos
# Kalau gagal:
else
    echo "⚠️ Health check failed - check logs: docker-compose logs"  # Pesan gagal beserta petunjuk melihat log
fi

# ============================================================
# PHASE 7: CLEANUP
# ============================================================
echo ""
echo "🧹 Phase 7: Cleanup"
echo "===================="

apt-get autoremove -y  # Hapus paket yang tidak lagi dipakai
apt-get autoclean -y  # Bersihkan cache paket

# ============================================================
# COMPLETE
# ============================================================
echo ""  # Baris kosong
echo "✅ Applify Setup Complete!"  # Pesan selesai
echo "=========================="  # Garis di bawah pesan
echo ""  # Baris kosong
echo "📋 Next Steps:"  # Judul langkah berikutnya
echo "1. SSH: ssh -i 22Des_010207.pem ubuntu@YOUR_IP"  # Petunjuk masuk lewat SSH
echo "2. Edit env: nano /var/www/applify/applify-smart-job-applications/project/backend/.env"  # Petunjuk menyunting .env
echo "3. Check status: docker-compose ps"  # Petunjuk melihat status kontainer
echo "4. View logs: docker-compose logs -f"  # Petunjuk melihat log
echo ""  # Baris kosong
echo "🌐 API URL: http://YOUR_IP/api/platforms"  # Alamat API
echo "📊 Health: http://YOUR_IP/health"  # Alamat health check
echo ""  # Baris kosong
echo "📊 System Status:"  # Judul status sistem
free -h  # Tampilkan pemakaian memori
df -h  # Tampilkan pemakaian disk
echo ""  # Baris kosong
echo "✅ Done - $(date)"  # Pesan akhir beserta waktu
