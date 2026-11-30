import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

type Rule = { names: string[]; action: string; errnoRet?: number; args: unknown[] | null; includes: object; excludes: object };

const profile = JSON.parse(readFileSync(join(process.cwd(), 'docker/chromium-seccomp.json'), 'utf8')) as {
  defaultAction: string;
  syscalls: Rule[];
};
/** The rules that apply to a syscall for every container: no capability, architecture or argument condition. */
const unconditional = (name: string) =>
  profile.syscalls.filter(
    (rule) => rule.names.includes(name) && !rule.args?.length && !Object.keys(rule.includes).length && !Object.keys(rule.excludes).length,
  );

describe('container seccomp profile', () => {
  it('still refuses syscalls it does not list', () => {
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO');
  });

  // runc 1.3.3 calls openat2 after it has loaded the profile. Without this rule `docker compose up` cannot start the container.
  it('allows openat2', () => {
    expect(unconditional('openat2').map((rule) => rule.action)).toEqual(['SCMP_ACT_ALLOW']);
  });

  // runc answers ENOSYS only for syscalls newer than the newest one listed. openat2 (437) is now the newest, so each of
  // these (428 to 436) has to say ENOSYS itself. With EPERM, glibc does not fall back from clone3 and threads cannot start.
  it.each(['open_tree', 'move_mount', 'fsopen', 'fsconfig', 'fsmount', 'fspick', 'pidfd_open', 'clone3', 'close_range'])(
    'answers %s with ENOSYS (not implemented)',
    (name) => {
      expect(unconditional(name).map((rule) => [rule.action, rule.errnoRet])).toEqual([['SCMP_ACT_ERRNO', 38]]);
    },
  );
});
