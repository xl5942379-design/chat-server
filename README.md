# 聊天服务器

给「聊天」iOS App 用的后端：注册登录、数字验证码、私信、群聊、称号、金币。
纯 Node 实现，**不需要 npm install**，没有第三方依赖。

## 本地运行

```bash
node index.js
```

默认监听 3000 端口，数据写到同目录的 `data.json`。

可用环境变量：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT` | 监听端口 | `3000` |
| `DATA_FILE` | 数据文件路径 | `./data.json` |

## 官方账号

首次启动自动创建：

- 用户名：`admin`
- 密码：`zhujun0909`
- 称号：官方，金币 999999，拥有发放称号和金币的权限

**上线后请第一时间在 App 的「我 → 修改密码」里把它改掉**，这个密码是公开的。

## 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 探活，App 填地址时用它验证 |
| POST | `/api/captcha` | 取验证码图片（base64 PNG） |
| POST | `/api/register` | 注册：用户名、密码、昵称、头像、验证码 |
| POST | `/api/login` | 登录 |
| POST | `/api/logout` | 退出 |
| GET | `/api/me` | 当前用户 |
| PATCH | `/api/me` | 改昵称/头像 |
| POST | `/api/password` | 改密码 |
| GET | `/api/users?q=` | 找人 |
| GET | `/api/conversations` | 会话列表 |
| POST | `/api/conversations/direct` | 开私聊 |
| POST | `/api/conversations/group` | 建群 |
| POST | `/api/conversations/:id/members` | 拉人进群 |
| GET | `/api/conversations/:id/messages` | 拉消息 |
| POST | `/api/conversations/:id/messages` | 发消息 |
| GET | `/api/admin/users` | 官方：所有用户 |
| POST | `/api/admin/title` | 官方：发称号 |
| POST | `/api/admin/coins` | 官方：发金币 |

实时消息走 WebSocket：`/ws?token=你的token`。

## 部署到 Render（免费）

1. 把本目录的文件传到一个 GitHub 仓库（`index.js`、`captcha.js`、`package.json` 三个文件放在仓库根目录）。
2. 打开 [dashboard.render.com](https://dashboard.render.com)，用 GitHub 账号登录。
3. 右上角 **New +** → **Web Service**。
4. 选 **Build and deploy from a Git repository** → 连接刚才那个仓库。
5. 填这几项：
   - **Name**：随便，比如 `chat-server`（它会变成网址前缀）
   - **Region**：Singapore 或 Oregon 都行
   - **Branch**：`main`
   - **Runtime**：`Node`
   - **Build Command**：留空
   - **Start Command**：`node index.js`
   - **Instance Type**：**Free**
6. 点 **Deploy Web Service**，等一两分钟，页面顶部会显示网址：`https://chat-server-xxxx.onrender.com`。
7. 这个网址就是 App 里要填的「服务器地址」。

> 免费实例 15 分钟没人用会休眠，下次打开 App 第一次请求会等 20-30 秒才醒，属于正常现象。

### 数据持久化（重要）

免费实例的磁盘是临时的：**服务重启或重新部署后，`data.json` 会丢，用户和聊天记录会回到初始状态**。
想长期保留有三种办法：

- 升级到付费实例（每月约 7 美元）+ 挂一个 Disk，把 `DATA_FILE` 指到磁盘里的路径；
- 换成国内任意一台 VPS（阿里云、腾讯云学生机都行），直接把 `data.json` 放在硬盘上；
- 告诉我，我把存储层换成免费的 Postgres（Neon / Supabase），数据就不会丢。

## 安全说明

- 密码用 `scrypt` 加盐哈希，不存明文。
- 登录 token 随机生成，存在 `data.json`，退出登录即失效。
- 验证码 3 分钟过期、一次性使用，并对注册和登录做了 IP 限流。
- `data.json` 里有密码哈希和 token，不要提交到公开仓库。
