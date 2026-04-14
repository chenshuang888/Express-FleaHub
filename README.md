# campus-market

一个基于 **Node.js + Express** 的校园二手交易/跳蚤市场小项目：后端提供 API（MySQL/Redis/JWT/邮件验证码/腾讯云 COS），前端为 `public/` 下的静态 HTML 页面（部分页面用 Vue3 CDN）。

> 你现在看到的仓库结构更偏“单体应用”：`server.js` 同时负责 API 与静态页面托管。

---

## 功能概览

- 邮箱验证码发送（Redis 存储 + 60s 限流 + 5min 过期）
- 注册（需邀请码 + 邮箱验证码）
- 登录
  - 密码登录
  - 邮箱验证码登录
- JWT 鉴权（`Authorization: Bearer <token>`）
- 商品发布：最多 5 张图片，单张最大 5MB（上传到 COS，MySQL 存 URL）
- 商品列表分页 / 分类筛选
- 商品搜索（关键字/按用户名倾向搜索）
- “我的发布”（接口名是 `/api/orders`，实际返回当前用户发布的 goods 列表）
- 个人资料获取/修改（含头像上传到 COS）
  - `remaining_chances` 机制：修改资料次数按月重置（每月 1 日 00:00，`Asia/Shanghai`）
- 健康检查：`/api/health`（检查 MySQL & Redis）

---

## 技术栈

- 运行时：Node.js（见 `package.json` 的 `engines`）
- Web 框架：Express
- 数据库：MySQL（`mysql2/promise`）
- 缓存/验证码：Redis
- 鉴权：JWT（`jsonwebtoken`）
- 密码：bcrypt
- 文件上传：multer（内存存储）
- 邮件：nodemailer
- 定时任务：node-cron
- 对象存储：Tencent Cloud COS（`cos-nodejs-sdk-v5`）

---

## 目录结构

```text
.
├─ server.js                 # API + 静态页面托管入口
├─ package.json
├─ config/
│  └─ cloud.js               # 读取 .env，提供 DB/COS 配置并做必填校验
├─ utils/
│  └─ uploadToCOS.js         # COS 上传封装（支持多图）
└─ public/                   # 仅托管此目录，避免暴露后端源码
   ├─ *.html                 # 前端页面
   ├─ config.js              # 前端 API 配置/封装（默认同源 /api）
   └─ assets/
```

---

## 快速开始（本地运行）

### 1) 准备环境

- Node.js + npm
- MySQL（建议本地或 Docker 均可）
- Redis（用于验证码与限流）
- 一个可用的 SMTP 账号（用于发送验证码邮件）
- 一个可用的腾讯云 COS（用于上传商品图片/头像）

> 如果你在 Windows 上安装 `bcrypt` 失败，通常需要安装对应的编译工具链；也可以考虑将代码切换为 `bcryptjs`（当前 `server.js` 使用的是 `bcrypt`）。

### 2) 安装依赖

```bash
npm install
```

> 仓库里目前有 `node_modules/` 目录；开源前请不要提交该目录（见下文“开源前检查清单”）。

### 3) 配置环境变量

复制示例文件并填写：

```bash
# macOS / Linux / Git-Bash
cp .env.example .env
```

```powershell
# Windows PowerShell
Copy-Item .env.example .env
```

然后按需修改 `.env`（变量解释见下节）。

### 4) 启动

开发模式（自动重启）：

```bash
npm run dev
```

直接启动：

```bash
npm run start
```

生产启动（注意：`npm run prod` 使用 `NODE_ENV=production ...` 写法，在 Windows PowerShell 下可能不生效）：

- Linux/macOS：

```bash
npm run prod
```

- Windows PowerShell：

```powershell
$env:NODE_ENV="production"; node server.js
```

启动后访问：

- 页面入口：`http://localhost:3000/`（默认是 `index.html`）
- API 健康检查：`http://localhost:3000/api/health`

---

## 环境变量说明

本项目使用 `dotenv` 读取根目录 `.env`。其中：

- `config/cloud.js` 会强校验 `DB_*` 与 `COS_*` 是否缺失（缺失直接退出进程）
- `server.js` 另外会用到 JWT、邮件、邀请码等配置

| 变量名 | 必填 | 说明 |
|---|---:|---|
| `PORT` | 否 | 服务端口，默认 `3000` |
| `NODE_ENV` | 否 | `development` / `production` |
| `JWT_SECRET` | 是 | JWT 签名密钥（务必使用长随机串） |
| `INVITATION_CODE` | 是 | 注册邀请码（`/api/register` 校验） |
| `DB_HOST` | 是 | MySQL Host |
| `DB_PORT` | 是 | MySQL Port |
| `DB_USER` | 是 | MySQL 用户 |
| `DB_PASSWORD` | 是 | MySQL 密码 |
| `DB_DATABASE` | 是 | MySQL 数据库名 |
| `REDIS_HOST` | 否 | Redis Host（默认 `localhost`） |
| `REDIS_PORT` | 否 | Redis Port（默认 `6379`） |
| `EMAIL_HOST` | 否 | SMTP Host（默认 `smtp.qq.com`） |
| `EMAIL_PORT` | 否 | SMTP Port（默认 `587`） |
| `EMAIL_USER` | 是 | 发件邮箱账号 |
| `EMAIL_PASS` | 是 | SMTP 密码/授权码 |
| `COS_SECRET_ID` | 是 | 腾讯云 SecretId |
| `COS_SECRET_KEY` | 是 | 腾讯云 SecretKey |
| `COS_BUCKET` | 是 | COS Bucket 名称 |
| `COS_REGION` | 是 | COS Region（如 `ap-shanghai`） |

---

## 数据库初始化（示例）

仓库当前没有提供迁移脚本/建表 SQL，你需要自行创建表结构。下面是根据 `server.js` 里的 SQL 读出来的**最小可运行示例**（字段可按需要扩展）：

```sql
CREATE TABLE users (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  username VARCHAR(50) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  password VARCHAR(255) NOT NULL,
  qq VARCHAR(20) DEFAULT NULL,
  avatar_url TEXT DEFAULT NULL,
  remaining_chances INT NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE goods (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  title VARCHAR(100) NOT NULL,
  description VARCHAR(500) NOT NULL,
  category VARCHAR(50) NOT NULL,
  status VARCHAR(50) NOT NULL,
  image_urls TEXT NOT NULL,
  userid BIGINT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_goods_user FOREIGN KEY (userid) REFERENCES users(id) ON DELETE CASCADE
);
```

---

## API 概览

后端接口统一以 `/api` 开头。

### 快速自检

启动后可以先跑一次：

```bash
npm run check-env
```

以及访问健康检查接口：

```text
GET http://localhost:3000/api/health
```

### 认证

需要登录的接口必须带上：

```http
Authorization: Bearer <JWT_TOKEN>
```

### 路由列表（与 `server.js` 保持一致）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---:|---|
| `POST` | `/api/send-verification-code` | 否 | 发送邮箱验证码（5 分钟有效，60 秒限流） |
| `POST` | `/api/register` | 否 | 注册（需要 `INVITATION_CODE` + 邮箱验证码） |
| `POST` | `/api/passwordlogin` | 否 | 邮箱 + 密码登录 |
| `POST` | `/api/codelogin` | 否 | 邮箱 + 验证码登录 |
| `PUT` | `/api/revisepassword` | 否 | 通过验证码重置密码 |
| `GET` | `/api/health` | 否 | 健康检查（MySQL/Redis） |
| `POST` | `/api/goodsubmit` | 是 | 发布商品（multipart，图片上传 COS） |
| `GET` | `/api/goods` | 是 | 商品列表（分页/分类） |
| `GET` | `/api/orders` | 是 | 当前用户发布的商品（命名为 orders） |
| `GET` | `/api/getuser` | 是 | 查询指定用户联系方式（通过 `userid`） |
| `GET` | `/api/getmymassage` | 是 | 获取当前用户资料（username/qq/avatar/remaining_chances） |
| `PUT` | `/api/reviseperson` | 是 | 修改资料 + 头像上传（消耗 `remaining_chances`） |
| `DELETE` | `/api/deleteGood` | 是 | 删除商品（仅商品发布者可删） |
| `GET` | `/api/search` | 是 | 搜索商品（`q` 参数） |

> 说明：本项目的接口请求/返回字段在不同页面里有轻微差异，建议以 `server.js` 实现为准。

### API 示例（curl）

1) 发送邮箱验证码：

```bash
curl -X POST http://localhost:3000/api/send-verification-code ^
  -H "Content-Type: application/json" ^
  -d "{\"email\":\"test@example.com\"}"
```

2) 注册（需要邀请码 + 邮箱验证码）：

```bash
curl -X POST http://localhost:3000/api/register ^
  -H "Content-Type: application/json" ^
  -d "{\"username\":\"alice\",\"email\":\"test@example.com\",\"password\":\"123456\",\"invitationCode\":\"YOUR_CODE\",\"verificationCode\":\"123456\"}"
```

3) 密码登录：

```bash
curl -X POST http://localhost:3000/api/passwordlogin ^
  -H "Content-Type: application/json" ^
  -d "{\"email\":\"test@example.com\",\"password\":\"123456\"}"
```

4) 发布商品（multipart/form-data）：

```bash
curl -X POST http://localhost:3000/api/goodsubmit ^
  -H "Authorization: Bearer <JWT_TOKEN>" ^
  -F "title=一台显示器" ^
  -F "describe=九成新，自提" ^
  -F "category=数码" ^
  -F "status=在售" ^
  -F "images=@C:\\path\\to\\1.jpg" ^
  -F "images=@C:\\path\\to\\2.jpg"
```

---

## 前端页面说明（静态 HTML）

`public/` 下的静态 HTML 由服务端托管（`server.js` 只暴露 `public/` 目录），常用页面示例：

- `index.html`：注册页
- `login.html`：登录页（密码/验证码）
- `homepage.html`：首页/商品列表/搜索
- `goodsubmit.html`：发布商品
- `vieworder.html`：我的发布（对应 `/api/orders`）
- `person.html`：个人信息展示
- `reviseperson.html`：修改个人信息（含头像上传）
- `password.html`：修改/重置密码
- `intructions.html`：使用说明（拼写为 intructions）

### API 调用方式

页面统一通过 `public/config.js` 暴露的 `API.fetch('/xxx', ...)` 访问接口，默认走同源 `/api`，便于开源后部署到任意域名。

如果你前后端分离部署，可以在页面逻辑执行前设置：`window.__API_BASE_URL__ = 'https://your-domain/api'`。

一个快速排查方式（确认页面里没有遗留写死域名）：

```powershell
# 示例：排查是否存在写死域名的 API 调用（按你的历史域名/关键字自行替换 Pattern）
Select-String -Path public\\*.html -Pattern "https://example.com/api" -SimpleMatch
```

---

## 部署建议（可选）

- 使用反向代理（Nginx/Caddy）托管 HTTPS，并把 `/api` 转发到 Node 服务端口
- 使用进程守护（PM2/systemd）运行 `node server.js`
- 为 Redis/MySQL 配置备份与监控
- 将 `JWT_SECRET`、邮箱授权码、COS 密钥等放到安全的密钥管理中（不要写入代码仓库）

---

## 开源前检查清单（强烈建议）

1. **不要提交敏感信息**：确保 `.env` 不会被推到 GitHub（本仓库已提供 `.gitignore`，但如果你之前已经提交过，需要执行 `git rm --cached .env`）
2. **不要提交依赖目录**：删除/取消跟踪 `node_modules/`（如 `git rm -r --cached node_modules`）
3. 确认前端未写死域名（见上节）
4. 如需公开演示环境，建议加上：请求限流、CSRF/安全头、上传类型更严格的校验、账号风控等

---

## License

本项目 `package.json` 当前标注为 `ISC`。
