// Test fixture: a host-access seam whose mount table and swap list are scripted, over a real private directory.
import { hostFs } from './credential-store.mjs';

/**
 * @param {string} runtimeDirectory real directory standing in for XDG_RUNTIME_DIR
 * @param {{ fsType?: string, mountOptions?: string, swaps?: string, uid?: number, pid?: number, extraMounts?: string[], alive?: (pid: number) => string | null }  // start time, null = no such process, 'unknown' = unreadable} [options]
 */
export function scriptedHost(
  runtimeDirectory,
  {
    fsType = 'tmpfs',
    mountOptions = 'rw,nosuid,nodev',
    swaps = 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n',
    uid,
    pid,
    extraMounts = [],
    alive,
  } = {},
) {
  const mountinfo = [
    '22 1 0:21 / / rw - ext4 /dev/vda rw',
    `36 22 0:30 / ${runtimeDirectory} ${mountOptions} - ${fsType} tmpfs rw`,
    ...extraMounts,
  ].join('\n');
  return {
    ...hostFs,
    readFile: (/** @type {string} */ file) => {
      if (file === '/proc/self/mountinfo') return mountinfo;
      if (file === '/proc/swaps') return swaps;
      const stat = /^\/proc\/(\d+)\/stat$/.exec(file);
      if (stat && alive) {
        const start = alive(Number(stat[1]));
        if (start === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        if (start === 'unknown') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return `${stat[1]} (node) S ${'0 '.repeat(18)}${start} 0`;
      }
      return hostFs.readFile(file);
    },
    realpath: (/** @type {string} */ file) => file,
    uid: () => uid ?? process.getuid?.(),
    pid: () => pid ?? process.pid,
  };
}
