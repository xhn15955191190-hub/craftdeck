请阅读仓库根目录的以下 4 份文件后，为独立 Minecraft 桌面启动器 CraftDeck 重新设计并打磨用户界面：
- docs/opus-ui-redesign-brief.md
- apps/desktop/renderer/src/api/launcherApi.ts
- apps/desktop/renderer/src/styles/tokens.css
- apps/desktop/renderer/src/hooks/useCraftDeck.ts

硬性要求：
1. 视觉方向采用 Direction A（克制的现代极简桌面工具，类似 Linear / Raycast，默认浅灰白底 `#F7F8FA` + 深色可切换，主强调色采用钢钴蓝 `#2563EB` / `#4F8BFF`）。
2. 严禁出现任何绿色（包括所有状态灯、按钮、徽章、进度条、背景高亮），也禁止 AI 常见的紫蓝霓虹渐变与信息堆砌。
3. 严格保持 5 个一级视图（开始 / 实例 / 下载 / 实验室开启后的联机 / 设置）+ 账号抽屉 + 全局下载进度胶囊，不得修改 launcherApi.ts 接口签名与业务钩子逻辑。
4. 默认窗口 1080×680，最小 920×600，中文字体清晰，数字/版本/端口使用 tabular-nums，长文件名安全截断，无横向溢出。

请按两阶段工作：
- 第 1 阶段：先审视现状并输出更新后的 design tokens 与 1 个可直接在浏览器打开确认视觉方向的高保真静态 HTML 原型（覆写所有 5 页 + 关键状态）。
- 等我拍板视觉方向后进入第 2 阶段：直接优化 React 组件与 CSS（配合 `npm run dev:ui` 实时预览），并基于真实窗口截图完成 2–3 轮 Look-and-Fix 视觉精修。
