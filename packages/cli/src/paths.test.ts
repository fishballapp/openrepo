import { describe, expect, it } from 'vitest';
import { assertRegular } from './git.ts';
import { mapPaths, resolverOf } from './paths.ts';
import { assertClosed, missingDependencies } from './select.ts';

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

  it('files entries replace the default mapping of their source', () => {
    const m = mapPaths(['.github/workflows/x-ci.yml'], 'projects/x', {
      '.github/workflows/x-ci.yml': '.github/workflows/ci.yml',
    });
    expect([...m]).toEqual([['.github/workflows/ci.yml', '.github/workflows/x-ci.yml']]);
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

  it.each([
    '../a.ts',
    '.git/hooks/x',
    'sub/.git/config',
    '/abs.ts',
    'a\\b.ts',
    'C:a.ts',
    'a//b.ts',
    './a.ts',
    '',
  ])('refuses escaping or non-canonical public path %j', publicPath => {
    expect(() => mapPaths(['a.ts'], 'projects/x', { 'a.ts': publicPath })).toThrow(/outside/);
  });

  it('resolves both ways and exposes sorted publicPaths', () => {
    const paths = resolverOf(mapPaths(['projects/x/b.ts', 'projects/x/a.ts'], 'projects/x', {}));
    expect(paths.toPublic('projects/x/a.ts')).toBe('a.ts');
    expect(paths.toPrivate('a.ts')).toBe('projects/x/a.ts');
    expect(paths.toPublic('nope')).toBeUndefined();
    expect(paths.publicPaths).toEqual(['a.ts', 'b.ts']);
  });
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

  it('is empty when the selection is closed', () => {
    expect(
      missingDependencies(new Set(['a/package.json', 'b/package.json']), [
        pkg('a', ['b']),
        pkg('b'),
      ]),
    ).toEqual([]);
  });

  it('names an unknown dependency', () => {
    expect(() => missingDependencies(new Set(['a/package.json']), [pkg('a', ['ghost'])])).toThrow(
      /ghost/,
    );
  });
});

describe('assertClosed', () => {
  it('fails when exclude removed a vendored manifest and names the edge', () => {
    expect(() => assertClosed(new Set(['a/package.json']), [pkg('a', ['b']), pkg('b')])).toThrow(
      /a depends on b \(b\) but its manifest is excluded/,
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
