#!/bin/bash
# Skrip bantu untuk menyiapkan server EC2 baru secara manual. Bukan bagian aplikasi yang berjalan di production; dipakai satu kali saat membuat mesin.
# Applify Backend Bootstrap Script
# Auto-install untuk Ubuntu 24.04 LTS
# Created: 20 May 2026

set -e  # Exit on error

echo "🚀 Starting Applify Backend Setup..."  # Cetak pesan awal ke layar

# 1. System Update
echo "📦 Updating system packages..."
apt-get update -y  # Segarkan daftar paket apt
apt-get upgrade -y  # Perbarui paket yang sudah terpasang

# 2. Install Docker
echo "🐳 Installing Docker..."
apt-get install -y docker.io docker-compose  # Pasang Docker dan docker-compose dari repositori Ubuntu
usermod -aG docker ubuntu  # Beri user ubuntu hak memakai Docker tanpa sudo
systemctl enable docker  # Aktifkan Docker saat boot
systemctl start docker  # Jalankan Docker sekarang

# 3. Install Node.js 22
echo "⬢ Installing Node.js 22..."
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -  # Unduh skrip pemasang Node.js 22 dari NodeSource lalu jalankan dengan bash
apt-get install -y nodejs  # Pasang Node.js

# 4. Install PM2 (optional, for non-Docker deploy)
echo "⚡ Installing PM2..."
npm install -g pm2  # Pasang PM2 (pengelola proses Node) secara global

# 5. Install Chrome/Chromium for Playwright
echo "🌐 Installing Chromium browser..."
apt-get install -y chromium-browser chromium-chromedriver  # Pasang Chromium untuk Playwright

# 6. Install Git and utilities
echo "🛠️ Installing utilities..."
apt-get install -y git curl wget htop nano vim  # Pasang alat bantu: git, curl, wget, htop, dan editor teks

# 7. Install Nginx
echo "🌐 Installing Nginx..."
apt-get install -y nginx  # Pasang Nginx (reverse proxy)
systemctl enable nginx  # Aktifkan Nginx saat boot

# 8. Setup swap (2GB untuk safety)
echo "💾 Setting up swap..."
fallocate -l 2G /swapfile  # Buat berkas swap 2 GB
chmod 600 /swapfile  # Batasi izin: hanya root
mkswap /swapfile  # Format berkas sebagai swap
swapon /swapfile  # Aktifkan swap sekarang
echo '/swapfile none swap sw 0 0' >> /etc/fstab  # Daftarkan swap di fstab agar aktif saat boot

# 9. Optimize system for Docker
echo "🔧 Optimizing system..."
sysctl -w vm.max_map_count=262144  # Naikkan batas peta memori virtual sekarang
echo 'vm.max_map_count=262144' >> /etc/sysctl.conf  # Simpan agar permanen setelah reboot

# 10. Create app directory
echo "📁 Creating application directory..."
mkdir -p /var/www/applify  # Buat folder aplikasi
chown ubuntu:ubuntu /var/www/applify  # Serahkan kepemilikan ke user ubuntu

# 11. Clone repository (as ubuntu user)
echo "📥 Cloning repository..."
su - ubuntu -c 'cd /var/www/applify && git clone https://github.com/Shenhan01-sys/applify-smart-job-applications.git'  # Clone repositori sebagai user ubuntu

# 12. Setup environment file template (J5-03: batasi izin berkas rahasia hanya pemilik 0600)
echo "📝 Creating environment template..."
umask 077  # Berkas baru hanya bisa dibaca pemiliknya (umask 077)
# Tulis templat .env lewat heredoc; baris di dalam heredoc adalah isi berkas, bukan perintah, jadi tidak diberi komentar.
cat > /var/www/applify/applify-smart-job-applications/project/backend/.env << 'EOF'
# Database
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key

# Server
PORT=4000
FRONTEND_URL=https://your-domain.com

# Security (GANTI INI!)
SESSION_ENCRYPTION_KEY=change-me-32-characters-key!!

# AI (Optional tapi recommended)
OPENROUTER_API_KEY=sk-or-v1-...

# Queue
REDIS_URL=redis://localhost:6379

# Tracing (Optional)
LANGFUSE_PUBLIC_KEY=
LANGFUSE_SECRET_KEY=
LANGFUSE_BASE_URL=https://cloud.langfuse.com
EOF

chown ubuntu:ubuntu /var/www/applify/applify-smart-job-applications/project/backend/.env  # Serahkan .env ke user ubuntu
chmod 600 /var/www/applify/applify-smart-job-applications/project/backend/.env  # Hanya pemilik boleh membaca dan menulis

# 13. Install PM2 ecosystem (as ubuntu user)
echo "📋 Setting up PM2..."
su - ubuntu -c 'cd /var/www/applify/applify-smart-job-applications/project/backend && npm install'  # Pasang dependency npm sebagai user ubuntu (label langkahnya menyebut PM2, tetapi perintahnya hanya npm install)

# 14. Setup Docker Compose to start on boot
echo "🔄 Setting up auto-start..."
# Tulis unit systemd agar Docker Compose jalan saat boot; isinya adalah teks berkas, bukan perintah.
cat > /etc/systemd/system/applify-docker.service << 'EOF'
[Unit]
Description=Applify Docker Compose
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
EOF

systemctl daemon-reload  # Muat ulang konfigurasi systemd
systemctl enable applify-docker  # Aktifkan layanan applify-docker saat boot

# 15. Create health check script
echo "🏥 Creating health check script..."
# Tulis skrip health check kecil lewat heredoc.
cat > /usr/local/bin/applify-health.sh << 'EOF'
#!/bin/bash
# Health check script
curl -f http://localhost:4000/health || exit 1
EOF
chmod +x /usr/local/bin/applify-health.sh  # Beri izin eksekusi

# 16. Final cleanup
echo "🧹 Cleaning up..."
apt-get autoremove -y  # Hapus paket yang tidak lagi dipakai
apt-get autoclean -y  # Bersihkan cache paket

echo ""  # Baris kosong
echo "✅ Setup Complete!"  # Pesan selesai
echo ""  # Baris kosong
echo "📋 Next Steps:"  # Judul langkah berikutnya
echo "1. SSH ke instance: ssh -i 22Des_010207.pem ubuntu@YOUR_IP"  # Petunjuk masuk lewat SSH
echo "2. Edit .env file: nano /var/www/applify/applify-smart-job-applications/project/backend/.env"  # Petunjuk menyunting .env
echo "3. Deploy: cd /var/www/applify/applify-smart-job-applications/project/backend && docker-compose up -d"  # Petunjuk menjalankan Docker Compose
echo ""  # Baris kosong
echo "📊 Resource Usage:"  # Judul pemakaian sumber daya
free -h  # Tampilkan pemakaian memori
df -h  # Tampilkan pemakaian disk
