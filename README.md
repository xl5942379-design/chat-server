# 玄谈 · 聊天服务器

给「玄谈」iOS App 用的后端：注册登录、数字验证码、私信、群聊、称号、金币、
发图片（客户端压到 80KB）、发文件（最大 1MB）、上传头像（压到 120KB）、双向删除。

纯 Node 实现，**不需要 npm install**，没有第三方依赖。

## 本地运行

```bash
node index.js
```

默认 3000 端口，数据都在 `./data/`（`data.json` + `files/`）。

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT` | 监听端口 | `3000` |
| `DATA_DIR` | 数据目录（含图片文件） | `./data` |

## Ubuntu 一键部署

把整个目录传到服务器（比如用 `scp -r`，或者先把 zip 传上去解压），然后：

```bash
cd 你解压出来的目录
chmod +x install.sh
sudo bash install.sh
```

脚本会做这些事：装 Node.js 20（没有就装）、把代码放到 `/opt/chat-server`、
配好 systemd 服务、装 nginx 做反向代理（WebSocket 也走通）、放行 80 端口，
最后打印访问地址。

装完访问 `http://你的服务器IP/`，看到 `{"ok":true,...}` 就成了。

常用命令：

```bash
systemctl status chat-server     # 看状态
journalctl -u chat-server -n 50  # 看日志
systemctl restart chat-server    # 重启
```

数据在 `/opt/chat-server/data/`，**备份这一个目录就够了**，换服务器时拷过去即可。

想上 HTTPS：用 `certbot --nginx` 申请证书即可，域名指向这台机器，
再在 App 里把服务器地址从 `http://` 改成 `https://`。

### 不用 nginx 也行

不想装 nginx，就直接开端口：

```bash
sudo ufw allow 3000/tcp
```

App 里填 `http://服务器IP:3000`。

## Render 免费部署（临时用）

1. GitHub 仓库 → Render → New → Web Service → Public Git Repository
2. Runtime `Node`，Build Command 填 `echo no-build-step`，Start Command 填 `node index.js`
3. Instance Type 选 Free

> 免费实例的磁盘是临时的，重启/重新部署会丢数据；正式用请上自己的 Ubuntu。

## 官方账号

首次启动自动创建：

- 用户名：`admin`
- 密码：`zhujun0909`
- 昵称：玄谈官方，称号：官方，金币 999999

上线后第一件事：在 App 里「我 → 修改密码」把它改掉。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 探活 |
| POST | `/api/captcha` | 取 4 位数字验证码图片（base64 PNG） |
| POST | `/api/register` | 注册 |
| POST | `/api/login` | 登录（token 不过期） |
| POST | `/api/logout` | 退出 |
| GET | `/api/me` | 当前用户 |
| PATCH | `/api/me` | 改昵称 / 传头像（`avatarData` base64） |
| POST | `/api/password` | 改密码 |
| GET | `/api/users?q=` | 找人 |
| GET | `/api/conversations` | 会话列表 |
| POST | `/api/conversations/direct` | 开私聊 |
| POST | `/api/conversations/group` | 建群 |
| POST | `/api/conversations/:id/members` | 拉人 |
| GET | `/api/conversations/:id/messages` | 拉消息 |
| POST | `/api/conversations/:id/messages` | 发消息（text / image / file） |
| POST | `/api/messages/:id/delete` | 双向删除（发送者或官方） |
| GET | `/files/<name>` | 图片和文件 |
| GET | `/api/admin/users` | 官方：所有用户 |
| POST | `/api/admin/title` | 官方：发称号 |
| POST | `/api/admin/coins` | 官方：发金币 |

实时消息走 WebSocket：`/ws?token=你的token`，事件有 `message`、`deleted`、`user`。

### 体积限制

| 类型 | 上限 |
| --- | --- |
| 聊天图片 | 300KB（App 会自动压到 80KB） |
| 头像 | 200KB（App 会自动压到 120KB） |
| 文件 | 1MB |
| 请求体 | 4MB（base64 会膨胀） |

## 安全

- 密码 scrypt 加盐哈希，不存明文
- token 随机，不过期，退出即失效
- 验证码 3 分钟过期、一次性、按 IP 限流
- `data/` 里有密码哈希、token 和所有图片，别提交到公开仓库
