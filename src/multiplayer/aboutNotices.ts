/**
 * Structured about-page / notices data for multiplayer third-party binaries.
 * Full license texts live under licenses/multiplayer/; this module is UI-safe JSON.
 */

export type MultiplayerNoticeComponent = {
  id: string;
  name: string;
  /** Display version when pinned (e.g. Terracotta v0.4.2). */
  version?: string;
  license: string;
  role: string;
  homepage: string;
  sourceArchive?: string;
  licenseFiles: string[];
  integration: string;
  copyrightNotice: string;
  exceptionSummary?: string;
};

export const MULTIPLAYER_ABOUT_NOTICES: {
  title: string;
  auditedAt: string;
  components: MultiplayerNoticeComponent[];
  residualRiskNotes: string[];
} = {
  title: '一键联机开源组件说明',
  auditedAt: '2026-10-31',
  components: [
    {
      id: 'terracotta',
      name: 'Terracotta（陶瓦联机）',
      version: 'v0.4.2',
      license: 'AGPL-3.0-or-later + packaging/HTTP-API exception',
      role: '联机内核（未修改二进制，子进程 + HTTP API）',
      homepage: 'https://github.com/burningtnt/Terracotta',
      sourceArchive: 'https://github.com/burningtnt/Terracotta',
      licenseFiles: [
        'licenses/multiplayer/terracotta-AGPL-exception-zh.txt',
        'licenses/multiplayer/terracotta-AGPLv3-NOTICE.txt'
      ],
      integration:
        '按需下载并校验 SHA-256（钉扎 v0.4.2）；以 --hmcl 子进程启动；仅经 HTTP API 交互；UI 显著标明版权。不修改陶瓦源码、不静态/动态链接。默认 IPC 仍为 Mock，真内核需另行批准。',
      copyrightNotice: 'Copyright (C) Terracotta / burningtnt 等上游作者（详见上游仓库）。',
      exceptionSummary:
        '上游例外：打包未修改二进制且不链接，或经 HTTP API / IPC 与未修改程序交互并在 UI 明显处标识版权时，不会导致调用方作品被 AGPL 覆盖。'
    },
    {
      id: 'easytier',
      name: 'EasyTier',
      license: 'LGPL-3.0',
      role: '陶瓦依赖的数据面（随陶瓦发行包提供；本启动器不单独链接）',
      homepage: 'https://github.com/EasyTier/EasyTier',
      licenseFiles: ['licenses/multiplayer/easytier-LGPL-3.0-NOTICE.txt'],
      integration: '不直接捆绑或链接 EasyTier；若未来轨道 A 子进程调用 easytier-core，将另附 LGPL 全文与对应源码获取方式。',
      copyrightNotice: 'Copyright EasyTier contributors（详见上游）。'
    },
    {
      id: 'scaffolding',
      name: 'Scaffolding-MC（协议）',
      license: '协议规范（实现以各启动器为准）',
      role: '房间码格式与互通约定',
      homepage: 'https://github.com/Scaffolding-MC/Scaffolding-MC',
      licenseFiles: [],
      integration: '本仓库实现邀请码编解码与校验以对齐互通；不复制上游启动器 UI 或品牌素材。',
      copyrightNotice: 'Scaffolding-MC 规范作者（详见上游仓库）。'
    }
  ],
  residualRiskNotes: [
    '陶瓦本身仍为 AGPL；例外不改变陶瓦自身的版权与源码提供义务。分发陶瓦二进制时须保留许可声明并提供对应源码链接。',
    '私有仓库在「未修改二进制 + HTTP API + UI 署名」路径下，按上游例外文字，调用方不被 AGPL 覆盖；此为上游声明的解读，不构成律师意见。若法务否定例外适用性，应停用陶瓦内核并切换到 EasyTier 子进程轨道 A。',
    '已钉扎 Terracotta v0.4.2（与 HMCL main 一致）：windows-x86_64 pkg SHA-256 07ebe139…70745f0。哈希不匹配时抛 KERNEL_HASH_MISMATCH 中文错误并拒绝执行；默认不跑真内核、不装 WinTun。'
  ]
};
