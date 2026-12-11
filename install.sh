#!/usr/bin/env bash
# 玄谈聊天服务器 · Ubuntu 一键安装
#
# 用法（在解压出来的目录里执行）：
#   chmod +x install.sh
#   sudo bash install.sh
#
# 装完：http://你的服务器IP/
set -euo pipefail

APP_DIR=/opt/chat-server
DATA_DIR=/opt/chat-server/data
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 sudo 运行：sudo bash install.sh"
  exit 1
fi

echo "==> 1/5 检查 Node.js"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 18 ]; then
  echo "    安装 Node.js 20（官方源）"
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "    node $(node -v)"

echo "==> 2/5 复制代码到 $APP_DIR"
mkdir -p "$APP_DIR" "$DATA_DIR/files"
cp "$SRC_DIR/index.js" "$SRC_DIR/captcha.js" "$SRC_DIR/package.json" "$APP_DIR/"
chown -R www-data:www-data "$APP_DIR"
chmod -R u+rwX "$APP_DIR"

echo "==> 3/5 安装 systemd 服务"
cp "$SRC_DIR/chat-server.service" /etc/systemd/system/chat-server.service
systemctl daemon-reload
systemctl enable chat-server >/dev/null 2>&1 || true
systemctl restart chat-server

echo "==> 4/5 安装 nginx 反向代理"
if ! command -v nginx >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y nginx
fi
cp "$SRC_DIR/nginx.conf" /etc/nginx/sites-available/chat-server
ln -sf /etc/nginx/sites-available/chat-server /etc/nginx/sites-enabled/chat-server
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
systemctl enable nginx >/dev/null 2>&1 || true

echo "==> 5/5 放行端口"
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
fi

sleep 1
if curl -fsS --max-time 5 http://127.0.0.1/api/health >/dev/null; then
  IP=$(curl -fsS --max-time 5 https://api.ipify.org || echo "你的服务器IP")
  echo
  echo "✅ 装好了：http://$IP/"
  echo "   官方账号：admin / zhujun0909"
  echo "   数据目录：$DATA_DIR（备份这个目录就行）"
  echo "   日志：/var/log/chat-server.log"
else
  echo "⚠️ 服务起来了但健康检查没过，看日志：journalctl -u chat-server -n 50"
  exit 1
fi
