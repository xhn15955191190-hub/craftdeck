const ERROR_MESSAGES: Record<string, string> = {
  // General launcher / IPC errors
  launcher_untrusted_sender: '请求来源不受信任，请重试。',
  launcher_invalid_request: '输入参数格式不正确，请检查后重试。',
  launcher_operation_failed: '操作失败，请稍后重试。',
  launcher_account_locked: '游戏正在启动中，请稍后再修改账号或服务配置。',
  launcher_game_running: '游戏正在运行，请先关闭游戏再修改实例文件。',
  launcher_prepare_busy: '正在处理登录或启动任务，请稍候。',
  launcher_resources_busy: '资源下载尚未完成，请等待完成后再启动。',
  launcher_java_required: '未检测到可用的 Java 运行时，请安装或在设置中手动指定 Java。',
  launcher_game_directory_required: '无法确定该实例的游戏目录，请在实例设置中检查。',
  launcher_loader_unsupported: '当前加载器暂不支持在线资源安装。',
  launcher_installation_not_ready: '安装任务尚未完成。',
  launcher_installation_not_owned: '该实例缺少安装记录。',
  launcher_installation_record_invalid: '实例安装记录损坏，请重新安装或导入。',
  launcher_pack_incomplete: '整合包尚未完整导入，请完成导入后再使用。',
  launcher_server_address_incomplete: '直连服务器地址缺少主机或端口。',
  launcher_settings_invalid: '接口配置文件无法读取。',
  launcher_secure_storage_unavailable: '当前系统安全存储不可用，无法加密保存密钥。',
  launcher_secure_storage_failed: '密钥加密校验失败，请重试。',
  microsoft_client_id_invalid: '微软 Client ID 格式不正确，应为 UUID（如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx）。',

  // Content & installation errors
  content_busy: '已有下载任务正在进行，请等待完成或先取消。',
  content_network_error: '网络连接失败，请检查网络或切换下载源后重试。',
  content_provider_unconfigured: 'CurseForge 镜像暂时不可用且未配置 CurseForge API Key，请稍后重试或改用 Modrinth。',
  curseforge_mirror_unavailable: 'CurseForge 镜像暂时不可用，可在「设置 → 外部服务」填写 API Key 回退官方，或稍后重试。',
  content_rate_limited: '请求过于频繁，请稍后再试。',
  content_not_found: '未找到对应的模组或资源版本。',
  game_installation_in_progress: '已有游戏版本正在安装中，请等待完成或先取消。',
  game_installation_cancelled: '安装已取消。',
  game_installation_network_error: '下载游戏文件时网络出错，请检查网络或切换下载源。',

  // Account errors
  ACCOUNT_INVALID_REQUEST: '账号参数格式不正确。',
  ACCOUNT_NOT_FOUND: '未找到该账号。',
  ACCOUNT_LIMIT_REACHED: '账号数量已达上限，请先移除不常用的账号。',
  ACCOUNT_NETWORK_ERROR: '无法连接到登录服务器，请检查网络连接。',
  ACCOUNT_INVALID_RESPONSE: '登录服务器返回了无法解析的响应。',
  ACCOUNT_OPERATION_CANCELLED: '登录已取消。',
  ACCOUNT_LOGIN_EXPIRED: '登录验证码已过期，请重新发起登录。',
  ACCOUNT_LOGIN_NOT_FOUND: '登录会话不存在或已结束。',
  ACCOUNT_REAUTHENTICATION_REQUIRED: '账号凭据已过期，请重新登录。',
  ACCOUNT_STORAGE_UNAVAILABLE: '系统安全存储不可用，无法保存正版或外置账号凭据。',
  ACCOUNT_STORAGE_INVALID: '本地账号凭据库损坏，请重新登录。',
  ACCOUNT_STORAGE_FAILED: '保存账号凭据失败。',
  MICROSOFT_CLIENT_ID_REQUIRED: '请先在「设置 → 外部服务」中配置微软 Client ID。',
  MICROSOFT_CONFIGURATION_CHANGED: '微软应用配置已变更，请重新发起登录。',
  MICROSOFT_APP_NOT_APPROVED: '该微软应用未通过 Minecraft 登录权限审批。',
  MICROSOFT_DEVICE_CODE_FAILED: '获取微软设备验证码失败，请检查 Client ID 是否正确并开启设备代码流。',
  MICROSOFT_AUTHORIZATION_DECLINED: '你已拒绝微软账号授权。',
  MICROSOFT_XBOX_PROFILE_REQUIRED: '该微软账号尚未创建 Xbox 资料，请先在 xbox.com 登录后重试。',
  MICROSOFT_FAMILY_ACTION_REQUIRED: '该微软账号受家庭组限制，需要家长同意后才能登录。',
  MICROSOFT_XSTS_FAILED: 'Xbox 安全令牌验证失败，请稍后重试。',
  MICROSOFT_GAME_NOT_OWNED: '该微软账号未拥有 Minecraft Java 版。',
  MICROSOFT_PROFILE_REQUIRED: '该账号尚未创建 Minecraft 角色名，请先在 minecraft.net 设置。',
  YGGDRASIL_HTTPS_REQUIRED: '外置登录服务器地址必须使用 HTTPS。',
  YGGDRASIL_DISCOVERY_FAILED: '无法识别该外置登录服务器，请检查 API 地址是否正确。',
  YGGDRASIL_SERVER_CONFIRMATION_REQUIRED: '请先校验外置登录服务器地址。',
  YGGDRASIL_AUTHENTICATION_FAILED: '邮箱或密码错误，登录失败。',
  YGGDRASIL_PROFILE_REQUIRED: '该外置账号下没有可用的游戏角色。'
};

/** Turn Electron IPC / backend errors into clean Chinese user messages. */
export function formatErrorMessage(error: unknown, fallback = '操作失败'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!raw.trim()) return fallback;
  // Strip Electron's "Error invoking remote method 'channel': Error: CODE" wrapper
  const stripped = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  if (ERROR_MESSAGES[stripped]) return ERROR_MESSAGES[stripped];
  const codeMatch = stripped.match(/\b([A-Z][A-Z0-9_]{3,}|[a-z]+_[a-z0-9_]{3,})\b/);
  if (codeMatch && ERROR_MESSAGES[codeMatch[1]!]) return ERROR_MESSAGES[codeMatch[1]!];
  return stripped || fallback;
}
