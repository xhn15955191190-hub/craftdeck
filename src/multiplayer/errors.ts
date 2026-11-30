/** Stable multiplayer error codes → Chinese operator-facing copy. */

export const MULTIPLAYER_ERROR_MESSAGES = {
  INVITE_EMPTY: '请粘贴邀请码。',
  INVITE_FORMAT: '邀请码格式不对，应为 U/XXXX-XXXX-XXXX-XXXX。',
  INVITE_ALPHABET: '邀请码含有无效字符（字母不含 I/O）。',
  INVITE_CHECKSUM: '邀请码校验失败，请向房主重新索取。',
  KERNEL_NOT_READY: '联机内核尚未就绪，请稍候或检查下载。',
  KERNEL_DOWNLOAD_FAILED: '联机内核下载失败，请检查网络或稍后重试。',
  KERNEL_HASH_MISMATCH: '联机内核校验失败，已删除损坏文件，请重试下载。',
  KERNEL_SPAWN_FAILED: '无法启动联机内核，请确认未被杀毒软件拦截。',
  KERNEL_API_TIMEOUT: '联机内核无响应，请重试或重启启动器。',
  HOST_NEED_LAN: '请先在游戏中「对局域网开放」，或手动填写端口。',
  HOST_BUSY: '已在开房或加入中，请先停止当前会话。',
  JOIN_BUSY: '已有联机会话进行中，请先离开再加入。',
  JOIN_FAILED: '加入房间失败，请确认房主在线且邀请码正确。',
  WINTUN_NEED_ADMIN: '首次使用虚拟网卡需要管理员权限，请按提示授权。',
  PORT_FORBIDDEN: '所选联机端口不可用，或与内核实际开房端口不一致，请换一个端口。',
  INVALID_REQUEST: '联机请求无效。',
  SESSION_IDLE: '当前没有联机会话。',
  UNSUPPORTED_PLATFORM: '当前系统暂不支持此联机内核。'
} as const;

export type MultiplayerErrorCode = keyof typeof MULTIPLAYER_ERROR_MESSAGES;

export class MultiplayerError extends Error {
  readonly code: MultiplayerErrorCode;

  constructor(code: MultiplayerErrorCode, detail?: string) {
    super(detail ? `${MULTIPLAYER_ERROR_MESSAGES[code]}（${detail}）` : MULTIPLAYER_ERROR_MESSAGES[code]);
    this.name = 'MultiplayerError';
    this.code = code;
  }
}

export function inviteParseReasonToError(
  reason: 'empty' | 'format' | 'alphabet' | 'checksum'
): MultiplayerError {
  switch (reason) {
    case 'empty':
      return new MultiplayerError('INVITE_EMPTY');
    case 'format':
      return new MultiplayerError('INVITE_FORMAT');
    case 'alphabet':
      return new MultiplayerError('INVITE_ALPHABET');
    case 'checksum':
      return new MultiplayerError('INVITE_CHECKSUM');
  }
}
