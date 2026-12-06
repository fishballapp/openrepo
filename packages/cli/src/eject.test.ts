import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineExport } from './config.ts';
import { eject, ejectFile } from './eject.ts';
import type { Plugin } from './plugin.ts';

vi.setConfig({ testTimeout: 30_000 });

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const write = (root: string, files: Record<string, string | Uint8Array>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};
const tree = (dir: string): string[] => listing(dir).filter(p => p !== '.openrepo');
const listing = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap(e =>
      e.isDirectory() ? listing(join(dir, e.name)).map(p => `${e.name}/${p}`) : [e.name],
    )
    .toSorted();

// A minimal ecosystem: `deps.txt` in a package dir lists the package dirs it depends on.
const depsPlugin: Plugin = {
  name: 'deps',
  packages: repo =>
    repo.files
      .filter(f => f.endsWith('/deps.txt'))
      .map(f => {
        const dir = f.slice(0, -'/deps.txt'.length);
        return { dir, manifest: f, name: dir, dependsOn: repo.read(f).split('\n').filter(Boolean) };
      }),
};

// A minimal scanner: every line saying LEAK leaks.
const leakScan: Plugin = {
  name: 'words',
  scan: async ({ files }) =>
    files.flatMap(({ path, content }) =>
      content
        .split('\n')
        .flatMap((text, index) =>
          text.includes('LEAK')
            ? [{ path, line: index + 1, rule: 'leak', excerpt: 'LEAK', isSecret: false }]
            : [],
        ),
    ),
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openrepo-eject-test-'));
  git(root, 'init', '-q', '--initial-branch=main');
  git(
    root,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const commit = (files: Record<string, string | Uint8Array>) => {
  write(root, files);
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'files');
};

describe('eject', () => {
  it('selects at HEAD, closes over deps, strips root, keeps modes, and ignores unstaged and staged edits', async () => {
    commit({
      'projects/x/README.md': 'x',
      'projects/x/packages/a/deps.txt': 'packages/shared\n',
      'projects/x/packages/a/run.sh': '#!/bin/sh\n',
      'projects/x/AGENTS.md': 'private',
      'packages/shared/deps.txt': '',
      'packages/shared/index.ts': 'export {}',
      'packages/unrelated/deps.txt': '',
      'root.json': '{}',
    });
    chmodSync(join(root, 'projects/x/packages/a/run.sh'), 0o755);
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'mode');
    writeFileSync(join(root, 'projects/x/README.md'), 'UNSTAGED EDIT');
    writeFileSync(join(root, 'projects/x/STAGED.txt'), 'STAGED ADDITION');
    git(root, 'add', 'projects/x/STAGED.txt');

    let exported: readonly string[] = [];
    await eject({
      configDir: root,
      dryRun: false,
      config: defineExport({
        root: 'projects/x',
        outDir: 'node_modules/.openrepo/x',
        include: ['projects/x', 'root.json'],
        exclude: ['projects/x/AGENTS.md'],
        plugins: [
          depsPlugin,
          {
            name: 'gen',
            transform: (file, paths) =>
              file.publicPath === 'README.md'
                ? `${file.content} + ${paths.toPrivate('README.md')}`
                : file.content,
            generate: async ({ emit, packages }) => {
              emit({ path: 'generated.txt', content: packages.map(p => p.dir).join(',') });
            },
            postExport: async ({ files }) => {
              exported = files;
            },
          },
        ],
      }),
    });

    const out = join(root, 'node_modules/.openrepo/x');
    expect(tree(out)).toEqual([
      'README.md',
      'generated.txt',
      'packages/a/deps.txt',
      'packages/a/run.sh',
      'packages/shared/deps.txt',
      'packages/shared/index.ts',
      'root.json',
    ]);
    expect(exported).toEqual(tree(out));
    expect(readFileSync(join(out, 'README.md'), 'utf8')).toBe('x + projects/x/README.md');
    expect(statSync(join(out, 'packages/a/run.sh')).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(out, 'generated.txt'), 'utf8').split(',').toSorted()).toEqual([
      'packages/shared',
      'projects/x/packages/a',
    ]);
  });

  it('lets exclude win over closure and names the edge', async () => {
    commit({
      'projects/x/packages/a/deps.txt': 'packages/shared\n',
      'packages/shared/deps.txt': '',
    });
    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x'],
          exclude: ['packages/shared/deps.txt'],
          plugins: [depsPlugin],
        }),
      }),
    ).rejects.toThrow(
      /projects\/x\/packages\/a depends on packages\/shared \(packages\/shared\) but its manifest is excluded/,
    );
  });

  it('writes outDir and skips postExport on dryRun', async () => {
    commit({ 'projects/x/a.txt': 'a' });
    const outDir = join(root, 'out');
    let postExportRan = false;

    await eject({
      configDir: root,
      dryRun: true,
      config: defineExport({
        root: 'projects/x',
        outDir,
        include: ['projects/x'],
        plugins: [
          {
            name: 'tracker',
            postExport: async () => {
              postExportRan = true;
            },
          },
        ],
      }),
    });

    expect(tree(outDir)).toEqual(['a.txt']);
    expect(postExportRan).toBe(false);
  });

  it('refuses symlinks, export-ignore files, and untracked files-map entries', async () => {
    commit({ 'projects/x/a.txt': 'a' });
    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x'],
          files: { 'missing.txt': 'missing.txt' },
        }),
      }),
    ).rejects.toThrow(/missing\.txt is not a tracked file or directory at HEAD/);

    commit({
      'projects/x/.gitattributes': 'ignored.txt export-ignore\n',
      'projects/x/ignored.txt': 'secret',
    });
    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x'],
        }),
      }),
    ).rejects.toThrow(/export-ignore/);

    symlinkSync('a.txt', join(root, 'projects/x/link.txt'));
    git(root, 'add', 'projects/x/link.txt');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'symlink');
    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x/link.txt'],
        }),
      }),
    ).rejects.toThrow(/projects\/x\/link\.txt is a symlink/);
  });

  it('empties only a dir it wrote itself, unless emptyOutDir says otherwise', async () => {
    commit({ 'projects/x/a.txt': 'a' });
    const attempt = (outDir: string, emptyOutDir = false) =>
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({ root: 'projects/x', outDir, emptyOutDir, include: ['projects/x'] }),
      });
    // A dir that exists and is not ours: refused, source intact.
    await expect(attempt('projects')).rejects.toThrow(/emptyOutDir/);
    await expect(attempt('..')).rejects.toThrow(/emptyOutDir/);
    expect(existsSync(join(root, 'projects/x/a.txt'))).toBe(true);
    // A dir that does not exist: created, and marked as ours.
    const out = join(root, 'out');
    await attempt(out);
    expect(existsSync(join(out, '.openrepo'))).toBe(true);
    // Ours: emptied and rewritten on the next eject.
    writeFileSync(join(out, 'stale.txt'), 'x');
    await attempt(out);
    expect(existsSync(join(out, 'stale.txt'))).toBe(false);
    // Not ours, but explicitly allowed.
    const foreign = join(root, 'foreign');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'theirs.txt'), 'x');
    await attempt(foreign, true);
    expect(existsSync(join(foreign, 'theirs.txt'))).toBe(false);
    expect(existsSync(join(foreign, 'a.txt'))).toBe(true);
  });

  it('enforces generator ownership and manifest boundaries while allowing self re-emit', async () => {
    commit({ 'projects/x/a.txt': 'a' });
    const outDir = join(root, 'out');
    const attempt = (plugins: Plugin[]) =>
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({ root: 'projects/x', outDir, include: ['projects/x'], plugins }),
      });
    await expect(
      attempt([
        { name: 'over', generate: async ({ emit }) => emit({ path: 'a.txt', content: 'x' }) },
      ]),
    ).rejects.toThrow(/over tried to overwrite selected file a\.txt/);
    await expect(
      attempt([
        { name: 'first', generate: async ({ emit }) => emit({ path: 'gen.txt', content: '1' }) },
        { name: 'second', generate: async ({ emit }) => emit({ path: 'gen.txt', content: '2' }) },
      ]),
    ).rejects.toThrow(/second tried to overwrite gen\.txt, generated by first/);
    await expect(
      attempt([
        {
          name: 'escape',
          generate: async ({ emit }) => emit({ path: '../escape.txt', content: 'x' }),
        },
      ]),
    ).rejects.toThrow(/escapes the tree/);
    await expect(
      attempt([
        {
          name: 'sneak',
          generate: async ({ staging }) => writeFileSync(join(staging, 'sneaky.txt'), 'x'),
        },
      ]),
    ).rejects.toThrow(/no one declared: sneaky\.txt/);

    await attempt([
      {
        name: 'rewrite',
        generate: async ({ emit }) => {
          emit({ path: 'gen.txt', content: 'pass1' });
          emit({ path: 'gen.txt', content: 'pass2' });
        },
      },
    ]);
    expect(readFileSync(join(outDir, 'gen.txt'), 'utf8')).toBe('pass2');
  });

  it('throws on a leak, does not create outDir, and does not run postExport', async () => {
    commit({ 'projects/x/a.txt': 'LEAK' });
    const outDir = join(root, 'out');
    let postExportRan = false;

    await expect(
      eject({
        configDir: root,
        dryRun: false,
        config: defineExport({
          root: 'projects/x',
          outDir,
          include: ['projects/x'],
          plugins: [
            leakScan,
            {
              name: 'tracker',
              postExport: async () => {
                postExportRan = true;
              },
            },
          ],
        }),
      }),
    ).rejects.toThrow(/the tree would leak:\n {2}a\.txt:1 {2}words\/leak {2}LEAK/);

    expect(existsSync(outDir)).toBe(false);
    expect(postExportRan).toBe(false);
  });

  it('hands scanners a binary file as latin1 and UTF-16 LE/BE by byte order mark', async () => {
    const utf16be = Buffer.from('LEAK', 'utf16le').swap16();
    commit({
      'projects/x/data.bin': Buffer.from([0, 1, ...Buffer.from(' LEAK '), 255]),
      'projects/x/utf16be.txt': Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be]),
      'projects/x/utf16le.txt': Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('LEAK', 'utf16le'),
      ]),
    });

    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x'],
          plugins: [leakScan],
        }),
      }),
    ).rejects.toThrow(
      /data\.bin:1 {2}words\/leak {2}LEAK\n {2}utf16be\.txt:1 {2}words\/leak {2}LEAK\n {2}utf16le\.txt:1 {2}words\/leak/,
    );
  });

  it('cuts a secret finding to 4 characters', async () => {
    commit({ 'projects/x/a.txt': 'a' });

    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x'],
          plugins: [
            {
              name: 'tokens',
              scan: async () => [{ path: 'a.txt', line: 1, rule: 'github', excerpt: 'ghp_secret' }],
            },
          ],
        }),
      }),
    ).rejects.toThrow(/a\.txt:1 {2}tokens\/github {2}ghp_…\n/);
  });

  it('succeeds when a leak matches allowLeaks', async () => {
    commit({ 'projects/x/a.txt': 'LEAK' });
    const outDir = join(root, 'out');
    let postExportRan = false;

    await eject({
      configDir: root,
      dryRun: false,
      config: defineExport({
        root: 'projects/x',
        outDir,
        include: ['projects/x'],
        allowLeaks: [{ path: 'a.txt', rule: 'words/leak' }],
        plugins: [
          leakScan,
          {
            name: 'tracker',
            postExport: async () => {
              postExportRan = true;
            },
          },
        ],
      }),
    });

    expect(existsSync(outDir)).toBe(true);
    expect(postExportRan).toBe(true);
  });

  it('throws when allowLeaks has a stale entry', async () => {
    commit({ 'projects/x/clean.txt': 'clean' });
    const outDir = join(root, 'out');

    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir,
          include: ['projects/x'],
          allowLeaks: [{ path: 'clean.txt', rule: 'words/leak' }],
          plugins: [leakScan],
        }),
      }),
    ).rejects.toThrow(
      /allowLeaks entries that match nothing, remove them: { path: 'clean.txt', rule: 'words\/leak' }/,
    );

    expect(existsSync(outDir)).toBe(false);
  });

  it('scans what plugins transformed and generated', async () => {
    commit({ 'projects/x/clean.txt': 'clean' });

    await expect(
      eject({
        configDir: root,
        dryRun: true,
        config: defineExport({
          root: 'projects/x',
          outDir: join(root, 'out'),
          include: ['projects/x'],
          plugins: [
            leakScan,
            { name: 'dirty-transform', transform: () => 'LEAK' },
            {
              name: 'dirty-generate',
              generate: async ({ emit }) => emit({ path: 'generated.txt', content: 'LEAK' }),
            },
          ],
        }),
      }),
    ).rejects.toThrow(/clean\.txt:1 {2}words\/leak {2}LEAK\n {2}generated\.txt:1/);
  });

  it('hands postExport a scan that redacts secrets and ignores allowLeaks', async () => {
    commit({ 'projects/x/allowed.txt': 'LEAK' });
    let findings: unknown;

    await eject({
      configDir: root,
      dryRun: false,
      config: defineExport({
        root: 'projects/x',
        outDir: join(root, 'out'),
        include: ['projects/x'],
        allowLeaks: [{ path: '**', rule: 'words/leak' }],
        plugins: [
          leakScan,
          {
            name: 'tokens',
            scan: async ({ files }) =>
              files
                .filter(({ content }) => content.includes('ghp_secret'))
                .map(({ path }) => ({ path, line: 1, rule: 'github', excerpt: 'ghp_secret' })),
          },
          {
            name: 'committer',
            postExport: async ({ scan }) => {
              findings = await scan([{ path: 'commit message', content: 'ghp_secret\nLEAK' }]);
            },
          },
        ],
      }),
    });

    expect(findings).toEqual([
      { path: 'commit message', line: 2, rule: 'words/leak', excerpt: 'LEAK', isSecret: false },
      { path: 'commit message', line: 1, rule: 'tokens/github', excerpt: 'ghp_…' },
    ]);
  });

  it('rejects config files with no default export or an invalid schema in ejectFile', async () => {
    const noDefault = join(root, 'empty.config.mjs');
    writeFileSync(noDefault, 'export const notDefault = 1;\n');
    await expect(ejectFile(noDefault, { dryRun: true })).rejects.toThrow(/has no default export/);

    const badSchema = join(root, 'bad.config.mjs');
    writeFileSync(badSchema, 'export default { root: "../escape", include: [] };\n');
    await expect(ejectFile(badSchema, { dryRun: true })).rejects.toThrow(/relative forward-slash/);
  });
});
