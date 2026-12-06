import { describe, expect, it } from 'vitest';
import { assertRegular } from './git.ts';
import { mapPaths } from './paths.ts';
import { missingDependencies } from './select.ts';

describe('mapPaths', () => {
  it('strips the root prefix on a directory boundary and keeps other paths', () => {
    const m = mapPaths(
      [
        'projects/x/packages/a/index.ts',
        'projects/x2/index.ts',
        'packages/cn/index.ts',
        'biome.json',
      ],
      'projects/x',
      {},
    );
    expect([...m]).toEqual([
      ['packages/a/index.ts', 'projects/x/packages/a/index.ts'],
      ['projects/x2/index.ts', 'projects/x2/index.ts'],
      ['packages/cn/index.ts', 'packages/cn/index.ts'],
      ['biome.json', 'biome.json'],
    ]);
  });

  it('a files entry naming a directory moves only paths under that directory', () => {
    const m = mapPaths(
      [
        'packages/cn/package.json',
        'packages/cn/src/index.ts',
        'packages/cn-extra/index.ts',
        'projects/x/packages/a/index.ts',
      ],
      'projects/x',
      { 'packages/cn': 'internal/cn' },
    );
    expect([...m]).toEqual([
      ['internal/cn/package.json', 'packages/cn/package.json'],
      ['internal/cn/src/index.ts', 'packages/cn/src/index.ts'],
      ['packages/cn-extra/index.ts', 'packages/cn-extra/index.ts'],
      ['packages/a/index.ts', 'projects/x/packages/a/index.ts'],
    ]);
  });

  it('the most specific files key wins, whatever the declaration order', () => {
    const m = mapPaths(['packages/cn/legacy/a.ts', 'packages/cn/b.ts'], 'projects/x', {
      'packages/cn': 'internal/cn',
      'packages/cn/legacy': 'vendor/legacy',
    });
    expect(m.get('vendor/legacy/a.ts')).toBe('packages/cn/legacy/a.ts');
    expect(m.get('internal/cn/b.ts')).toBe('packages/cn/b.ts');
  });

  it('refuses two sources on one public path and names both', () => {
    expect(() =>
      mapPaths(['projects/x/packages/cn/a.ts', 'packages/cn/a.ts'], 'projects/x', {}),
    ).toThrow(/both projects\/x\/packages\/cn\/a\.ts and packages\/cn\/a\.ts/);
  });

  it.each(['../a.ts', '.git/hooks/x', '/abs.ts', 'C:a.ts', 'a//b.ts'])(
    'refuses escaping or non-canonical public path %j',
    publicPath => {
      expect(() => mapPaths(['a.ts'], 'projects/x', { 'a.ts': publicPath })).toThrow(/outside/);
    },
  );
});

const pkg = (dir: string, dependsOn: string[] = []) => ({
  dir,
  manifest: `${dir}/package.json`,
  name: dir,
  dependsOn,
});

describe('missingDependencies', () => {
  it('walks unselected dependencies transitively and terminates on cycles', () => {
    const packages = [pkg('a', ['b']), pkg('b', ['c', 'a']), pkg('c', ['b']), pkg('d')];
    expect(missingDependencies(new Set(['a/package.json']), packages)).toEqual(['b', 'c']);
  });

  it('names an unknown dependency', () => {
    expect(() => missingDependencies(new Set(['a/package.json']), [pkg('a', ['ghost'])])).toThrow(
      /ghost/,
    );
  });
});

describe('assertRegular', () => {
  it('allows regular and executable files and rejects symlinks and submodules', () => {
    const modes = new Map([
      ['file.txt', '100644'],
      ['run.sh', '100755'],
      ['link', '120000'],
      ['sub', '160000'],
    ]);
    expect(() => assertRegular(modes, ['file.txt', 'run.sh'])).not.toThrow();
    expect(() => assertRegular(modes, ['link'])).toThrow(/link is a symlink/);
    expect(() => assertRegular(modes, ['sub'])).toThrow(/sub is a submodule/);
  });
});
