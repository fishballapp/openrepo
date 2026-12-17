import { describe, expect, it } from 'vitest';
import {
  assertOnlyPruned,
  parseLockfile,
  parseWorkspaceLockfile,
  reachablePatches,
} from './lockfile.ts';
import {
  entryMatchesAny,
  matchDroppedPeerOverride,
  overridePackages,
  overrideTarget,
  packageNameOf,
  publicWorkspaceYaml,
  toPackages,
  WorkspaceYamlSchema,
  workspaceDependencyNames,
  workspaceDirs,
} from './workspace.ts';

describe('workspaceDirs', () => {
  it('matches pnpm globs against manifest dirs, negations honoured', () => {
    const files = [
      'packages/a/package.json',
      'packages/ignored/package.json',
      'projects/x/packages/b/package.json',
      'projects/x/package.json',
      'spikes/s/package.json',
      'package.json',
    ];
    expect(
      workspaceDirs(
        ['packages/*', 'projects/*/packages/*', 'spikes/*', '!packages/ignored', '!spikes/**'],
        files,
      ),
    ).toEqual(['packages/a', 'projects/x/packages/b']);
  });
});

describe('workspaceDependencyNames', () => {
  it('accepts * ^ ~, deduplicates across sections, and refuses empty, alias, and path forms', () => {
    expect(
      workspaceDependencyNames({
        dependencies: { a: 'workspace:*', b: 'workspace:^', c: '^1.0.0' },
        devDependencies: { a: 'workspace:*', d: 'workspace:~' },
      }),
    ).toEqual(['a', 'b', 'd']);
    expect(() => workspaceDependencyNames({ dependencies: { a: 'workspace:' } })).toThrow(/alias/);
    expect(() => workspaceDependencyNames({ dependencies: { a: 'workspace:other@*' } })).toThrow(
      /alias/,
    );
    expect(() => workspaceDependencyNames({ dependencies: { a: 'workspace:../a' } })).toThrow(
      /alias/,
    );
  });
});

describe('toPackages', () => {
  it('resolves dependsOn by name and refuses duplicates and unknown workspace deps', () => {
    const packages = toPackages(
      new Map([
        ['packages/a', { name: '@x/a', dependencies: { '@x/b': 'workspace:*' } }],
        ['packages/b', { name: '@x/b' }],
      ]),
    );
    expect(packages.find(p => p.name === '@x/a')?.dependsOn).toEqual(['packages/b']);
    expect(() =>
      toPackages(
        new Map([
          ['p/a', { name: 'dup' }],
          ['p/b', { name: 'dup' }],
        ]),
      ),
    ).toThrow(/two workspace packages are named dup/);
    expect(() =>
      toPackages(
        new Map([['p/a', { name: '@x/a', dependencies: { '@x/missing': 'workspace:*' } }]]),
      ),
    ).toThrow(/@x\/missing, which is not a workspace package/);
  });
});

describe('overrideTarget', () => {
  it('takes the last selector segment without its range', () => {
    expect(overrideTarget('@types/node')).toBe('@types/node');
    expect(overrideTarget('docs>vite')).toBe('vite');
    expect(overrideTarget('foo@1>@scope/bar@^2')).toBe('@scope/bar');
    expect(overridePackages('foo@1>@scope/bar@^2')).toEqual(['foo', '@scope/bar']);
  });
});

describe('matchDroppedPeerOverride', () => {
  it('matches only dropped non-removal overrides whose target is absent and whose scope applies', () => {
    const matcher = matchDroppedPeerOverride(
      {
        '@types/node': 'catalog:',
        'expo-sqlite': 'catalog:',
        'drizzle-orm>better-sqlite3': '^11',
        'gone-parent>gone-peer': '^2',
        'vitepress>vite': 'catalog:',
        'drizzle-orm>removed-peer': '-',
        'global-removed': '-',
      },
      { '@types/node': 'catalog:' },
      new Set(['@types/node', 'drizzle-orm', 'other-pkg', 'vite']),
    );
    // Unscoped absent override matches any surviving package for that peer only.
    expect(matcher('drizzle-orm', 'expo-sqlite')).toBe(true);
    expect(matcher('other-pkg', 'expo-sqlite')).toBe(true);
    expect(matcher('drizzle-orm', 'pg')).toBe(false);
    // Scoped override with surviving parent and absent target matches only that parent.
    expect(matcher('drizzle-orm', 'better-sqlite3')).toBe(true);
    expect(matcher('other-pkg', 'better-sqlite3')).toBe(false);
    // Scoped override whose parent is absent never exempts unrelated surviving packages.
    expect(matcher('other-pkg', 'gone-peer')).toBe(false);
    // Override whose target survives, kept overrides, and '-' removal overrides never match.
    expect(matcher('other-pkg', 'vite')).toBe(false);
    expect(matcher('other-pkg', '@types/node')).toBe(false);
    expect(matcher('drizzle-orm', 'removed-peer')).toBe(false);
    expect(matcher('other-pkg', 'global-removed')).toBe(false);
  });
});

describe('publicWorkspaceYaml', () => {
  const source = {
    packages: ['packages/*'],
    catalog: { vite: '^8', zod: '^4', unused: '1' },
    catalogs: { web: { react: '^19', unused: '1' } },
    overrides: { '@types/node': 'catalog:' },
    minimumReleaseAge: 10080,
    catalogMode: 'strict',
  };

  it('keeps only referenced catalog entries and the portable settings', () => {
    const out = publicWorkspaceYaml(
      { ...source, catalog: { ...source.catalog, '@types/node': '^24' } },
      ['packages/a'],
      [{ dependencies: { vite: 'catalog:' }, devDependencies: { react: 'catalog:web' } }],
      { overrides: source.overrides, allowBuilds: { '@types/node': true, gone: false } },
    );
    expect(out).toEqual({
      packages: ['packages/a'],
      minimumReleaseAge: 10080,
      catalogMode: 'strict',
      overrides: { '@types/node': 'catalog:' },
      allowBuilds: { '@types/node': true, gone: false },
      catalog: { '@types/node': '^24', vite: '^8' },
      catalogs: { web: { react: '^19' } },
    });
  });

  it('keeps the catalog entry of a dependency that is also a plain-range peer', () => {
    const out = publicWorkspaceYaml(
      source,
      ['packages/a'],
      [{ peerDependencies: { zod: '^4' }, devDependencies: { zod: 'catalog:' } }],
      { overrides: {}, allowBuilds: {} },
    );
    expect(out).toMatchObject({ catalog: { zod: '^4' } });
  });

  it('refuses an unclassified setting, an unsupported one, and honours keep/drop', () => {
    const empty = { overrides: {}, allowBuilds: {} };
    expect(() => publicWorkspaceYaml({ ...source, mystery: 1 }, [], [], empty)).toThrow(
      /not classified/,
    );
    expect(() => publicWorkspaceYaml({ ...source, pnpmfile: 'x' }, [], [], empty)).toThrow(
      /not supported/,
    );
    expect(
      publicWorkspaceYaml({ ...source, mystery: 1 }, [], [], empty, { keep: ['mystery'] }),
    ).toMatchObject({ mystery: 1 });
    expect(
      publicWorkspaceYaml({ ...source, pnpmfile: 'x' }, [], [], empty, { drop: ['pnpmfile'] }),
    ).not.toHaveProperty('pnpmfile');
    expect(
      publicWorkspaceYaml({ ...source, publicHoistPattern: ['x'] }, [], [], empty),
    ).toMatchObject({ publicHoistPattern: ['x'] });
    expect(publicWorkspaceYaml(source, ['pub/a'], [], empty, { keep: ['packages'] })).toMatchObject(
      {
        packages: ['pub/a'],
      },
    );
  });

  it('fails on a missing catalog entry', () => {
    expect(() =>
      publicWorkspaceYaml(source, [], [{ dependencies: { ghost: 'catalog:' } }], {
        overrides: {},
        allowBuilds: {},
      }),
    ).toThrow(/ghost/);
  });

  it('preserves grouped catalog settings alongside pruned entries', () => {
    const groupedSource = WorkspaceYamlSchema.parse({
      packages: ['packages/*'],
      catalog: {
        mode: 'strict',
        unused: 'prune',
        defaultSaveTarget: 'web',
        entries: { '@types/node': '^24', vite: '^8', unused: '^1' },
      },
      catalogs: { web: { react: '^19', unused: '^1' } },
      overrides: { '@types/node': 'catalog:' },
      minimumReleaseAge: 10080,
    });
    expect(
      publicWorkspaceYaml(
        groupedSource,
        ['packages/a'],
        [{ dependencies: { vite: 'catalog:' }, devDependencies: { react: 'catalog:web' } }],
        { overrides: groupedSource.overrides ?? {}, allowBuilds: {} },
      ),
    ).toEqual({
      packages: ['packages/a'],
      minimumReleaseAge: 10080,
      overrides: { '@types/node': 'catalog:' },
      catalog: {
        mode: 'strict',
        unused: 'prune',
        defaultSaveTarget: 'web',
        entries: { '@types/node': '^24', vite: '^8' },
      },
      catalogs: { web: { react: '^19' } },
    });

    // Keeps grouped settings (including defaultSaveTarget, which pnpm creates on add) with
    // `entries: {}` when no default catalog entry is referenced.
    expect(
      publicWorkspaceYaml(groupedSource, ['packages/a'], [], { overrides: {}, allowBuilds: {} }),
    ).toEqual({
      packages: ['packages/a'],
      minimumReleaseAge: 10080,
      catalog: { mode: 'strict', unused: 'prune', defaultSaveTarget: 'web', entries: {} },
    });
  });

  it('omits an unconfigured grouped catalog block when no default entry is referenced', () => {
    const entriesOnlySource = WorkspaceYamlSchema.parse({
      packages: ['packages/*'],
      catalog: { entries: { vite: '^8' } },
    });
    expect(
      publicWorkspaceYaml(entriesOnlySource, ['packages/a'], [], {
        overrides: {},
        allowBuilds: {},
      }),
    ).toEqual({ packages: ['packages/a'] });
  });

  it('rejects invalid grouped catalog settings and unknown sibling keys', () => {
    expect(() =>
      WorkspaceYamlSchema.parse({
        packages: ['packages/*'],
        catalog: { unused: 'bogus', entries: {} },
      }),
    ).toThrow();
    expect(() =>
      WorkspaceYamlSchema.parse({
        packages: ['packages/*'],
        catalog: { mode: 'strict', unknownOption: true, entries: {} },
      }),
    ).toThrow();
  });

  it('supports default catalog pins defined under catalogs.default and rejects defining both', () => {
    const catalogsDefaultSource = WorkspaceYamlSchema.parse({
      packages: ['packages/*'],
      catalogs: { default: { zod: '^4', unused: '^1' }, web: { react: '^19' } },
    });
    expect(
      publicWorkspaceYaml(
        catalogsDefaultSource,
        ['packages/a'],
        [{ dependencies: { zod: 'catalog:' }, devDependencies: { react: 'catalog:web' } }],
        { overrides: {}, allowBuilds: {} },
      ),
    ).toEqual({
      packages: ['packages/a'],
      catalogs: { default: { zod: '^4' }, web: { react: '^19' } },
    });
    expect(() =>
      publicWorkspaceYaml(
        {
          packages: ['packages/*'],
          catalog: { zod: '^4' },
          catalogs: { default: { zod: '^4' } },
        },
        ['packages/a'],
        [],
        { overrides: {}, allowBuilds: {} },
      ),
    ).toThrow(/both `catalog` and `catalogs\.default`/);
  });
});

describe('parseLockfile', () => {
  it('refuses a lockfile that is not v9', () => {
    expect(() => parseLockfile({ lockfileVersion: '6.0' })).toThrow(/only 9\.x/);
    expect(() => parseLockfile({ lockfileVersion: '9.0' })).not.toThrow();
  });
});

describe('parseWorkspaceLockfile', () => {
  it('selects the unique workspace document in a multi-document lockfile', () => {
    const multiDoc = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .: {}',
      '---',
      "lockfileVersion: '9.0'",
      'settings:',
      '  autoInstallPeers: true',
      'packages:',
      '  vite@8: {}',
    ].join('\n');
    expect(parseWorkspaceLockfile(multiDoc).packages).toEqual({ 'vite@8': {} });
  });

  it('rejects multi-document lockfiles without a unique settings document and invalid YAML', () => {
    const none = "lockfileVersion: '9.0'\n---\nlockfileVersion: '9.0'\n";
    expect(() => parseWorkspaceLockfile(none)).toThrow(/no unique workspace lockfile document/);
    const two = "lockfileVersion: '9.0'\nsettings: {}\n---\nlockfileVersion: '9.0'\nsettings: {}\n";
    expect(() => parseWorkspaceLockfile(two)).toThrow(/no unique workspace lockfile document/);
    expect(() => parseWorkspaceLockfile('packages: [unclosed')).toThrow(/Flow sequence/);
  });
});

describe('assertOnlyPruned', () => {
  const before = parseLockfile({
    packages: { 'a@1': { x: 1, optional: true, dev: true }, 'b@1': { x: 1 } },
    snapshots: { 'a@1': { optional: true }, 'b@1': {} },
  });
  it('accepts a subset and ignores optional/dev reachability marks', () => {
    expect(() =>
      assertOnlyPruned(
        before,
        parseLockfile({ packages: { 'a@1': { x: 1 } }, snapshots: { 'a@1': {} } }),
      ),
    ).not.toThrow();
  });
  it('refuses a new or changed entry', () => {
    expect(() =>
      assertOnlyPruned(before, parseLockfile({ packages: { 'c@1': {} }, snapshots: {} })),
    ).toThrow(/new/);
    expect(() =>
      assertOnlyPruned(before, parseLockfile({ packages: { 'a@1': { x: 2 } }, snapshots: {} })),
    ).toThrow(/changed/);
  });
  // The registry can deprecate a version at any time, and pnpm records it on the next resolve.
  it('accepts an entry the registry has deprecated since', () => {
    expect(() =>
      assertOnlyPruned(
        before,
        parseLockfile({
          packages: { 'a@1': { x: 1, deprecated: 'use 2' } },
          snapshots: { 'a@1': {} },
        }),
      ),
    ).not.toThrow();
  });
  it('accepts a snapshot re-keyed by its peers when every version is unchanged', () => {
    const peers = parseLockfile({
      packages: { 'a@1': { x: 1, peerDependencies: { p: '*' } }, 'p@1': { x: 1 } },
      snapshots: { 'a@1(p@1)': { dependencies: { p: '1' } }, 'p@1': {} },
    });
    expect(() =>
      assertOnlyPruned(
        peers,
        parseLockfile({
          packages: { 'a@1': { x: 1, peerDependencies: { p: '*' } } },
          snapshots: { 'a@1': {} },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      assertOnlyPruned(
        peers,
        parseLockfile({
          packages: { 'a@1': { x: 1, peerDependencies: { p: '*' } } },
          snapshots: { 'a@2': {} },
        }),
      ),
    ).toThrow(/new/);
  });
  it('refuses an edge that moved between two versions both present before', () => {
    const two = parseLockfile({
      packages: { 'a@1': {}, 'b@1': {}, 'b@2': {} },
      snapshots: { 'a@1': { dependencies: { b: '1' } }, 'b@1': {}, 'b@2': {} },
    });
    expect(() =>
      assertOnlyPruned(
        two,
        parseLockfile({
          packages: { 'a@1': {}, 'b@2': {} },
          snapshots: { 'a@1': { dependencies: { b: '2' } }, 'b@2': {} },
        }),
      ),
    ).toThrow(/changed/);
    // The same edge, re-keyed by a peer further down, is the re-keying pnpm does.
    expect(() =>
      assertOnlyPruned(
        two,
        parseLockfile({
          packages: { 'a@1': {}, 'b@1': {} },
          snapshots: { 'a@1(p@1)': { dependencies: { b: '1(p@1)' } }, 'b@1': {} },
        }),
      ),
    ).not.toThrow();
  });
  it('allows existing peer ranges of dropped absent overrides to revert, while rejecting additions, deletions, and unrelated changes', () => {
    const withOverriddenPeers = parseLockfile({
      packages: {
        'drizzle-orm@0.45.2': {
          resolution: { integrity: 'sha512-aaa' },
          peerDependencies: { 'expo-sqlite': '~58.0.18', pg: '>=8' },
        },
        'other@1.0.0': {
          resolution: { integrity: 'sha512-bbb' },
          peerDependencies: { 'expo-sqlite': '^1' },
        },
      },
      snapshots: { 'drizzle-orm@0.45.2': {}, 'other@1.0.0': {} },
    });
    const scopedMatcher = matchDroppedPeerOverride(
      { 'drizzle-orm>expo-sqlite': 'catalog:' },
      {},
      new Set(['drizzle-orm', 'other']),
    );
    const reverted = parseLockfile({
      packages: {
        'drizzle-orm@0.45.2': {
          resolution: { integrity: 'sha512-aaa' },
          // Reordered keys still compare structurally equal when only the matched peer reverted.
          peerDependencies: { pg: '>=8', 'expo-sqlite': '>=14.0.0' },
        },
        'other@1.0.0': {
          resolution: { integrity: 'sha512-bbb' },
          peerDependencies: { 'expo-sqlite': '^1' },
        },
      },
      snapshots: { 'drizzle-orm@0.45.2': {}, 'other@1.0.0': {} },
    });
    expect(() =>
      assertOnlyPruned(withOverriddenPeers, reverted, undefined, scopedMatcher),
    ).not.toThrow();
    expect(() => assertOnlyPruned(withOverriddenPeers, reverted)).toThrow(/changed/);
    // Unrelated package declaring the same peer is NOT exempted by a scoped override.
    expect(() =>
      assertOnlyPruned(
        withOverriddenPeers,
        parseLockfile({
          packages: {
            'other@1.0.0': {
              resolution: { integrity: 'sha512-bbb' },
              peerDependencies: { 'expo-sqlite': '^99' },
            },
          },
          snapshots: { 'other@1.0.0': {} },
        }),
        undefined,
        scopedMatcher,
      ),
    ).toThrow(/changed/);
    // Adding a peer from nothing or deleting an existing peer is rejected even if matched.
    const globalMatcher = matchDroppedPeerOverride(
      { 'expo-sqlite': 'catalog:' },
      {},
      new Set(['drizzle-orm', 'no-peers']),
    );
    expect(() =>
      assertOnlyPruned(
        parseLockfile({
          packages: { 'no-peers@1.0.0': { resolution: { integrity: 'sha512-ccc' } } },
          snapshots: { 'no-peers@1.0.0': {} },
        }),
        parseLockfile({
          packages: {
            'no-peers@1.0.0': {
              resolution: { integrity: 'sha512-ccc' },
              peerDependencies: { 'expo-sqlite': '>=14.0.0' },
            },
          },
          snapshots: { 'no-peers@1.0.0': {} },
        }),
        undefined,
        globalMatcher,
      ),
    ).toThrow(/changed/);
    expect(() =>
      assertOnlyPruned(
        withOverriddenPeers,
        parseLockfile({
          packages: {
            'drizzle-orm@0.45.2': {
              resolution: { integrity: 'sha512-aaa' },
              peerDependencies: { pg: '>=8' },
            },
          },
          snapshots: { 'drizzle-orm@0.45.2': {} },
        }),
        undefined,
        globalMatcher,
      ),
    ).toThrow(/changed/);
    // Changing an unmatched peer or resolution integrity still throws.
    expect(() =>
      assertOnlyPruned(
        withOverriddenPeers,
        parseLockfile({
          packages: {
            'drizzle-orm@0.45.2': {
              resolution: { integrity: 'sha512-aaa' },
              peerDependencies: { 'expo-sqlite': '>=14.0.0', pg: '>=9' },
            },
          },
          snapshots: { 'drizzle-orm@0.45.2': {} },
        }),
        undefined,
        globalMatcher,
      ),
    ).toThrow(/changed/);
    expect(() =>
      assertOnlyPruned(
        withOverriddenPeers,
        parseLockfile({
          packages: {
            'drizzle-orm@0.45.2': {
              resolution: { integrity: 'sha512-different' },
              peerDependencies: { 'expo-sqlite': '>=14.0.0', pg: '>=8' },
            },
          },
          snapshots: { 'drizzle-orm@0.45.2': {} },
        }),
        undefined,
        globalMatcher,
      ),
    ).toThrow(/changed/);
  });
});

describe('assertOnlyPruned importers', () => {
  const before = parseLockfile({
    importers: {
      'projects/x/packages/a': {
        dependencies: {
          zod: { specifier: '^4', version: '4.1.0' },
          '@f/s': { specifier: 'workspace:*', version: 'link:../../../../packages/s' },
        },
      },
    },
    packages: { 'zod@4.1.0': {}, 'zod@4.2.0': {} },
    snapshots: { 'zod@4.1.0': {}, 'zod@4.2.0': {} },
  });
  const importerOf = (pub: string) => (pub === 'packages/a' ? 'projects/x/packages/a' : undefined);
  it('allows moved workspace links and refuses a re-resolved registry version', () => {
    const ok = parseLockfile({
      importers: {
        'packages/a': {
          dependencies: {
            zod: { specifier: '^4', version: '4.1.0' },
            '@f/s': { specifier: 'workspace:*', version: 'link:../s' },
          },
        },
      },
      packages: { 'zod@4.1.0': {} },
      snapshots: { 'zod@4.1.0': {} },
    });
    expect(() => assertOnlyPruned(before, ok, importerOf)).not.toThrow();
    const switched = parseLockfile({
      importers: { 'packages/a': { dependencies: { zod: { specifier: '^4', version: '4.2.0' } } } },
      packages: { 'zod@4.2.0': {} },
      snapshots: { 'zod@4.2.0': {} },
    });
    expect(() => assertOnlyPruned(before, switched, importerOf)).toThrow(/re-resolved zod/);
    const rekeyedPeer = parseLockfile({
      importers: {
        'packages/a': { dependencies: { zod: { specifier: '^4', version: '4.1.0(p@1)' } } },
      },
      packages: { 'zod@4.1.0': {} },
      snapshots: { 'zod@4.1.0': {} },
    });
    expect(() => assertOnlyPruned(before, rekeyedPeer, importerOf)).not.toThrow();
    const added = parseLockfile({
      importers: {
        'packages/a': { dependencies: { extra: { specifier: '^1', version: '1.0.0' } } },
      },
      packages: {},
      snapshots: {},
    });
    expect(() => assertOnlyPruned(before, added, importerOf)).toThrow(
      /re-resolved extra in packages\/a: absent → 1\.0\.0/,
    );
  });

  it('catches root importer re-resolution under pass-2 identity mapping', () => {
    const pass1 = parseLockfile({
      importers: { '.': { devDependencies: { zod: { specifier: '^4', version: '4.1.0' } } } },
      packages: { 'zod@4.1.0': {}, 'zod@4.2.0': {} },
      snapshots: { 'zod@4.1.0': {}, 'zod@4.2.0': {} },
    });
    const pass2 = parseLockfile({
      importers: { '.': { devDependencies: { zod: { specifier: '^4', version: '4.2.0' } } } },
      packages: { 'zod@4.2.0': {} },
      snapshots: { 'zod@4.2.0': {} },
    });
    expect(() => assertOnlyPruned(pass1, pass2, publicImporter => publicImporter)).toThrow(
      /re-resolved zod in \.: 4\.1\.0 → 4\.2\.0/,
    );
  });
});

describe('reachablePatches', () => {
  it('finds exact and peer-suffixed patched versions in the pruned packages', () => {
    const after = parseLockfile({
      packages: { 'lib@1.2.3(peer@1)': {}, 'exact@2.0.0': {}, 'other@1': {} },
      snapshots: {},
    });
    expect(
      reachablePatches(after, {
        'lib@1.2.3': 'p.patch',
        'exact@2.0.0': 'e.patch',
        'gone@1': 'g.patch',
      }),
    ).toEqual(['lib@1.2.3', 'exact@2.0.0']);
  });
});

describe('packageNameOf', () => {
  it('takes the name off a lockfile key or a list entry', () => {
    expect(packageNameOf('vite@8.0.1')).toBe('vite');
    expect(packageNameOf('@scope/name@1.2.3(peer@2.0.0)')).toBe('@scope/name');
    expect(packageNameOf('@scope/*')).toBe('@scope/*');
    expect(packageNameOf('name@1.0.0 || 1.0.1')).toBe('name');
    expect(packageNameOf(' plain ')).toBe('plain');
  });
});

describe('entryMatchesAny', () => {
  const names = new Set(['@acme/tool', 'left-pad', 'vite']);

  it('matches a name, a name with versions, and a * pattern', () => {
    expect(entryMatchesAny('vite', names)).toBe(true);
    expect(entryMatchesAny('left-pad@1.3.0 || 1.2.0', names)).toBe(true);
    expect(entryMatchesAny('@acme/*', names)).toBe(true);
    expect(entryMatchesAny('left-*', names)).toBe(true);
  });

  it('does not match what the tree lacks, and treats everything but * literally', () => {
    expect(entryMatchesAny('@other/*', names)).toBe(false);
    expect(entryMatchesAny('ghost', names)).toBe(false);
    expect(entryMatchesAny('vit', names)).toBe(false);
    expect(entryMatchesAny('v.te', names)).toBe(false);
    expect(entryMatchesAny('@acme', names)).toBe(false);
  });
});

describe('publicWorkspaceYaml name lists', () => {
  const source = {
    packages: ['x'],
    minimumReleaseAge: 10080,
    minimumReleaseAgeExclude: ['@mine/*', '@theirs/*'],
    onlyBuiltDependencies: ['esbuild', 'sharp'],
  };

  it('writes the kept entries of each list and leaves a list with none out', () => {
    expect(
      publicWorkspaceYaml(source, ['a'], [], {
        overrides: {},
        allowBuilds: {},
        nameLists: { minimumReleaseAgeExclude: ['@mine/*'], onlyBuiltDependencies: [] },
      }),
    ).toEqual({
      packages: ['a'],
      minimumReleaseAge: 10080,
      minimumReleaseAgeExclude: ['@mine/*'],
    });
  });
});
