# CraftDeck 零成本私有语音中继 + TURN 部署指南（约 2 分钟）

使用 Cloudflare 免费套餐（Workers 每天 10 万次请求免费 + Cloudflare Realtime TURN 每月 **1 TB 流量免费**），即可获得专属私有开黑语音房，彻底绕开公共代理并在校园网 / 对称 NAT 下实现 99.5%+ 秒连通。

## 第一步：部署信令 Worker

在本目录打开终端，执行：

```powershell
cd deploy/voice-relay
npx wrangler login
npx wrangler deploy
```

部署成功后终端会输出类似地址：
`https://craftdeck-voice-relay.<你的子域>.workers.dev`

对应的 CraftDeck 信令地址即为：
`wss://craftdeck-voice-relay.<你的子域>.workers.dev/room`

## 第二步（推荐）：开启免费 1 TB/月 TURN 穿透与防盗用令牌

1. **设置私有访问令牌**（防止陌生人蹭你的 Worker）：
   ```powershell
   npx wrangler secret put RELAY_TOKEN
   ```
   输入任意随机密码（如 `my-friends-2026`），随后信令地址写成：
   `wss://craftdeck-voice-relay.<你的子域>.workers.dev/room?token=my-friends-2026`

2. **开启 Cloudflare Realtime TURN（零配置自动下发短期凭据，客户端不存密钥）**：
   - 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Calls / Realtime** → **TURN Keys** → 创建一个免费 TURN Key，记下 `Key ID` 和 `API Token`。
   - 运行下面两条命令写入 Worker Secret：
     ```powershell
     npx wrangler secret put CF_TURN_KEY_ID
     npx wrangler secret put CF_TURN_API_TOKEN
     ```
   - 完成后，CraftDeck 每次进房会自动请求 `/turn` 拉取 1 小时有效期的临时 TURN 凭据，朋友电脑上**完全不用填 TURN 账号密码**。

## 第三步：接入 CraftDeck（两种方式任选）

- **方式 A（单机即填即用）**：打开 CraftDeck → 侧栏 **「开黑语音」** → **高级网络设置** → 粘贴你的 `wss://.../room` 地址并保存。
- **方式 B（打包预置给所有朋友免配置）**：
  - 本地打包前设置环境变量：`$env:VITE_DEFAULT_VOICE_SIGNALING_URL = "wss://craftdeck-voice-relay.<你的子域>.workers.dev/room?token=..."` 再运行 `npm run desktop:package`。
  - 或在 GitHub 仓库 **Settings → Secrets → Actions** 中添加名为 `VITE_DEFAULT_VOICE_SIGNALING_URL` 的 Secret，GitHub Actions 自动发版时会自动内置进安装包！
