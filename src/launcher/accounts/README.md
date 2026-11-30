# 启动器账户域

本模块为 Electron 主进程持有的玩家账户服务，与 `MC_AUTH` / Mineflayer 队友登录分开。代码基于 `f25c44f` 的启动器审计后新增；不修改既有 UI、IPC、启动参数构造或依赖。本阶段使用原生 `fetch`、Node crypto 和已有 zod，不复制其他启动器的 OAuth client ID。

## 接入契约

```ts
import { LauncherAccountService } from './launcherAccountService.js';

const service = new LauncherAccountService({
  storageDirectory: absolutePrivateUserDataDirectory,
  safeStorage, // 项目现有 AsyncSafeStorageAdapter，真实 Electron 加密适配器
  readMicrosoftClientId: () => trustedApplicationSettings.microsoftClientId,
});
```

测试可注入 `vault`、`fetch`、`now`、`pollDelay`。生产必须使用同一个主进程服务实例；所有持久化更改在该实例内串行。`EncryptedLauncherAccountVault` 将账户、当前选择和令牌写在同一个加密 envelope 中，写入使用唯一临时文件、fsync、原子 rename；rename 失败保留旧文件。没有不加密的降级路径。安全存储不可用/损坏返回固定错误，不自动抹掉或重置账户。

公开类型与请求 schema 位于 `src/desktop/launcherAccountSchemas.ts`。

| 方法 | 输入 | 安全返回 |
|---|---|---|
| `getCatalog()` | 无 | 安全账户列表、activeAccountId、Microsoft 应用配置状态 |
| `addOffline({name})` | 1–16 位英文、数字或下划线 | catalog |
| `setActive({accountId})` | 本地账户 ID | catalog |
| `beginMicrosoftLogin()` | 无 | `needs_configuration` 或设备验证码挑战 |
| `completeMicrosoftLogin({attemptId})` | 本次挑战 ID | 等待轮询和完整认证链后返回 catalog |
| `cancelLogin({attemptId})` | 已知登录尝试 ID | `{cancelled:boolean}` |
| `discoverYggdrasil(serverUrl)` | HTTPS 地址 | 最终 API 地址与服务名，无凭据 |
| `loginYggdrasil({serverUrl,username,password,attemptId?})` | 用户明确选择的服务与一次性密码 | authenticated catalog 或公开 profile 选择列表 |
| `selectYggdrasilProfile({attemptId,profileId})` | 本次挑战中的 profile | catalog |
| `refresh({accountId})` | 本地账户 ID | catalog；永久失败变为 needs_login，临时失败允许重试 |
| `forget({accountId})` | 本地账户 ID | 删除本地凭据后的 catalog |
| `dispose()` | 无 | 主进程退出时取消所有登录、轮询和刷新 |

`resolveLaunchIdentity({accountId?})` **仅主进程内部调用，严禁注册到 IPC 或 preload**。它返回与 `LaunchIdentity` 兼容的 `{kind,playerName,uuid,accessToken,xuid?,clientId?,authServer?}`。外置登录还返回 `requiresAuthlibInjector:true`，根启动服务必须下载、校验 agent 后补 `authlibInjectorPath`，缺失时阻止启动。真实 access token 必须进入游戏进程的标准认证参数；不能将实际参数返回 renderer、记录到日志或放入诊断包。普通本机进程检查工具仍可能看到游戏命令行，不宣称能隐藏于操作系统。

catalog 显式投影 `id/provider/profile/status/serverUrl?/serverName?/updatedAt`，不包含密码、登录标识、refresh token、access token、client token 或设备私码。`configured` 仅表示配置了格式有效的本应用 client ID，不表示该应用通过 Minecraft 审核或真人登录已成功。`ready` 表示可选择的账户记录；需要时仍在启动前刷新/校验，不能显示成“已进入世界”。

## 微软认证链

主进程使用固定 Microsoft consumers device-code endpoint，请求 `XboxLive.signin offline_access`，保留 device_code，只向 renderer 提供 user_code、官方验证地址、attemptId 与期限。支持 `authorization_pending`、`slow_down`、429/5xx 的有限间隔轮询、到期、拒绝和主动取消。设备码轮询完成后执行 Xbox Live → XSTS（Minecraft relying party）→ Minecraft access token → Java entitlement → Minecraft profile。只在全部完成后提交账户；OAuth 成功本身不会生成“登录成功”的账户。

过期前两分钟内会用同一应用的 refresh token 刷新；刷新令牌轮换写回，没有轮换时保留原令牌。不同配置的 client ID 不会拿旧令牌继续刷新。永久失效需要重新登录，临时网络失败保留私有凭据但本次启动失败，不自动切为离线身份。未知的服务令牌均按 opaque string 处理，不依赖解析 Microsoft JWT。

需要用户或应用维护者在真实环境完成的步骤：

1. 为本应用注册支持个人 Microsoft 账户的应用，启用 public client/device-code flow。桌面客户端不嵌入 client secret，也不借用 XMCL、PCL、Prism 或官方启动器的 ID。
2. 确认 Minecraft Game Service 对该应用的访问资格；注册成功与服务批准分开。没有批准时可得到 `MICROSOFT_APP_NOT_APPROVED`，不会更换成其他应用的 ID。
3. 玩家主动开始登录，在 Microsoft 官方浏览器页面输入本次验证码，选择账号并自行完成同意、MFA、家长/年龄或 Xbox profile 补全步骤。
4. 账号需要有效 Java Edition 访问资格与 Minecraft profile。订阅、特殊地区和真实服务策略仍需要真人验收，fake transport 不能证明这些场景。

Microsoft 的 device-code/public-client 流程已核对官方文档：[设备授权流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code)、[应用注册](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)、[public-client 配置](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-configuration)。2026-10-23 核查时，旧 Minecraft AppRegInfo 帮助页未返回正文，`https://aka.ms/mce-reviewappid` 可观察到跳往 Microsoft Forms，但表内政策/受理资格未能核实；不得把论坛中互相矛盾的 ID@Xbox 建议写成保证可用的审批路线。

## 外置认证与取消边界

authlib 账户身份按认证 API 地址 + 登录标识 + profile UUID 区分，相同 UUID 在不同服务上不合并。密码只用于本次 HTTPS authenticate 请求，不保存在 vault；UI 也必须清空密码输入并避免 analytics、console、状态历史或备份记录该值。服务端多 profile 时，用私有 token 执行 refresh 绑定所选 profile，不向 renderer 返回 token。

ALI/redirect 发现只发送无凭据 GET，最多六步，禁止 HTTPS 降级。密码和 token 请求均 `redirect:manual`，不将凭据转发到 HTTP 重定向目标。发现跨 origin API 时，登录返回 `YGGDRASIL_SERVER_CONFIRMATION_REQUIRED`，根 UI 应先展示 `discoverYggdrasil` 的最终地址，让用户明确选择该地址后重新调用登录；不会静默把密码送往不同域名。规范来源：[authlib-injector 启动器技术规范](https://yushijinhun.github.io/authlib-injector/en/launcher-technical-specification.html)。

Yggdrasil UI 应在开始前生成可选 `attemptId` 并随请求传入，使 HTTP 请求尚未结束时也能调用 `cancelLogin`。微软挑战返回的 attemptId 可直接用于取消。每次持久化前，vault 在加密和临时文件 fsync 之后、rename 之前再次检查登录期限、取消与当前 client ID；取消赢得这个边界时不会落盘。进入最终提交段后 `cancelLogin` 返回 false，UI 不得将其描述成已取消。`forget` 取消待完成的登录与该账户刷新，防止迟到结果重新加入账户；忘记当前账号后不暗中切换另一个账号。它清理本机凭据，不宣称撤销 Microsoft 浏览器端同意授权或其他设备的会话。

根 IPC 必须仅信任主窗口 frame，严格校验请求，限定每个窗口能操作自己的登录 attempt；不得让桌宠或任意页面获取账户列表/调用认证操作。不要把原始第三方 HTTP 错误体序列化到 UI。`LauncherAccountError` 只含固定 `code/retryable`。

## 开源评估与真实证据边界

已核实 [`@xmcl/user`](https://github.com/Voxelum/x-minecraft-launcher/blob/master/packages/user/package.json) 与 [`@xmcl/installer`](https://github.com/Voxelum/x-minecraft-launcher/blob/master/packages/installer/package.json) 真实存在、MIT，现源码在 `Voxelum/x-minecraft-launcher`；旧 core-node 仓库已归档。2026-10-23 registry 看到 user 4.4.2、installer 6.3.6，但 installer 的 workspace 发布兼容性需要实际 npm 安装验证；本模块不引入该包。`@xmcl/user` 负责 Xbox/XSTS/Minecraft 与 Yggdrasil 接口，OAuth 是 launcher 额外的 MSAL 适配器，不能把安装 user 包等同于完整登录。参考 [MicrosoftAuthenticator](https://github.com/Voxelum/x-minecraft-launcher/blob/master/packages/user/microsoft.ts)、[OAuth 适配器](https://github.com/Voxelum/x-minecraft-launcher/blob/master/xmcl-runtime/user/accountSystems/MicrosoftOAuthClient.ts)。本模块根据接口文档独立实现，没有复制其 client ID 或代码。

authlib-injector 当前为 **AGPLv3-or-later + AUTHLIB-INJECTOR exception**。官方例外包含原样捆绑 binary、HTTP IPC 与 Java agent 加载，不能简单标记成 MIT/GPL；发行时仍需保留其许可、来源与所分发版本对应的源码取得方式。参见 [COPYING](https://github.com/yushijinhun/authlib-injector/blob/develop/COPYING.md) 和 [完整许可及例外](https://github.com/yushijinhun/authlib-injector/blob/develop/AGPLv3-with-authlib-injector-exception.txt)。本模块只生成 agent 要求，不下载或修改 JAR。

测试使用 fake Microsoft/Yggdrasil transports、mock vault，以及系统临时目录中的确定性测试加密适配器。证明的是请求链、投影、并发/取消/刷新与原子持久化行为，不是真实 Microsoft 应用批准、玩家登录、系统 DPAPI、网络服务当前兼容性或游戏启动验收。未读取用户的已有账户/凭据，没有真实登录、游戏或模型调用。
