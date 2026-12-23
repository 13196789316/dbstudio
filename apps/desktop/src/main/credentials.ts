/**
 * 凭据加密（spec §8.2）
 * - 明文只在主进程内存中短暂存在，用 safeStorage 加密后落盘
 * - 渲染进程只看得到「是否已设置密码」布尔值
 * - Linux 无 keychain 时 safeStorage 可能不可用 → 降级由调用方提示
 */
import { safeStorage } from 'electron';

export const credentials = {
  isEncryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable();
  },

  encrypt(plain: string): Buffer {
    return safeStorage.encryptString(plain);
  },

  decrypt(enc: Buffer): string {
    return safeStorage.decryptString(enc);
  },

  /** 打日志/报错前脱敏 */
  redact(text: string): string {
    return text
      .replace(/(password\s*[=:]\s*)(\S+)/gi, '$1***')
      .replace(/(pwd\s*[=:]\s*)(\S+)/gi, '$1***')
      .replace(/(Password\w*\s*[=:]\s*)(\S+)/gi, '$1***');
  },
};
