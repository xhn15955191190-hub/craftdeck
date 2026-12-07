# CraftDeck

极简、干净、专为朋友开黑打造的 Minecraft 桌面启动器（Windows x64 / Electron + React + TypeScript）。

---

## 核心特性

- **零折腾装游戏 & Java**：
  - 原版 / Fabric / Forge / NeoForge / Quilt 一键安装，默认国内镜像 + 官方源自动切换，支持一键测速。
  - 并行扫描本机 Java + 一键下载官方 Adoptium Java 8 / 17 / 21，自动匹配版本；内置笔记本双显卡快捷切独显入口。
  - 自动发现电脑上已有的官方启动器 / HMCL / PCL2 `.minecraft` 目录，一键接入。
- **全能拖入即装（Smart Drop）**：
  - 把整合包（`.mrpack` / CurseForge / MCBBS / HMCL / MultiMC `.zip`）、模组（`.jar`）、第三方地图存档、光影包、材质包、数据包、64×64 皮肤图片、实例封面、配置备份包直接拖进窗口，自动分析内部结构并一键安装。
- **开黑神装**：
  - **内置轻量版 KOOK 语音房**：WebRTC Opus 全版本通用、不用装语音模组；回声消除 / 降噪 / VAD 键盘门限 / 麦克风回听 / 成员独立 0–200% 音量 / 全局闭麦快捷键（`Ctrl+Shift+M`）/ 游戏内透明鼠标穿透发言人 HUD；游戏切档或闪退均不断麦。
  - **一键 P2P 联机（可选）**：基于 Terracotta / EasyTier，无需公网 IP 即可局域网联机，支持一键导出「开黑同步包」发给朋友 1:1 复刻环境，并支持模组差异对比（Mod Diff）与一键补装缺失模组。
- **深度实例与存档管理**：
  - 可视化 `options.txt` 设置、游戏内配置安全编辑（自动备份）、新建实例默认简体中文、模组开关预设方案、模组冲突二分排查（持久化状态，切页不丢）、崩溃嫌疑模组一键停用。
  - `level.dat` 快捷世界规则编辑器（Java MUTF-8 完整支持，免 NBTExplorer 改游戏模式 / 开作弊 / 极限模式死亡救档 / 清天气，永久保留首次备份）、单人世界一键直进（`--quickPlaySingleplayer`）、`servers.dat` 双向同步、启动前自动滚动备份（留 5 份）。
  - 游戏实时内存与运行时间监控、导出独立 `.bat` 启动脚本、一键配置迁移包、磁盘占用分析与安全清理。

---

## 安装与自动发版

### 好友安装
从 [Releases](../../releases) 下载最新的 `CraftDeck Setup x.y.z.exe` 双击安装即可。CraftDeck 启动时会自动静默检查 GitHub Releases 新版本。

### 自动发版（GitHub Actions）
项目已内置 `.github/workflows/ci.yml` 和 `.github/workflows/release.yml`：
1. 推送代码到 `main` 会自动跑类型检查、单元测试与桌面构建。
2. 打版本标签并推送即可自动打包 Windows 单文件安装程序并发布 Release：
   ```powershell
   git tag v0.1.0
   git push origin v0.1.0
   ```
3. （可选）部署完你自己的 0 元 Cloudflare 语音中继后，在仓库 **Settings → Secrets → Actions** 添加 `VITE_DEFAULT_VOICE_SIGNALING_URL`，发版时会自动预置给所有朋友免配置使用。详见 [deploy/voice-relay/README.md](./deploy/voice-relay/README.md)。

---

## 本地开发与验证

```powershell
# 安装依赖
npm install

# 类型检查
npm run typecheck

# 单元测试 + 安全与对抗回归测试
npx vitest run --maxWorkers=2

# 构建桌面端主进程 / Preload / 渲染层
npm run desktop:build

# 打包 Windows 单文件 NSIS 安装程序（输出到 release/dist）
npx electron-builder --config apps/desktop/electron-builder.json -c.directories.output=release/dist

# 运行真机 Electron 打包版 E2E 冒烟测试
npm run test:e2e
```

---

## 开源许可
MIT License。第三方组件许可证随程序打包在 `licenses/` 目录。
