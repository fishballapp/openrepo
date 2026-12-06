import { describe, expect, it } from 'vitest';
import { typescript } from './index.ts';

const paths = (entries: Record<string, string>) => {
  const inverse = new Map(Object.entries(entries).map(([pub, priv]) => [priv, pub]));
  return {
    toPublic: (p: string) => inverse.get(p),
    toPrivate: (p: string) => entries[p],
    publicPaths: Object.keys(entries).toSorted(),
  };
};

const transform = typescript().transform;
if (transform === undefined) throw new Error('no transform');

describe('typescript plugin', () => {
  const resolver = paths({
    'tsconfig.base.json': 'tsconfig.base.json',
    'packages/a/tsconfig.json': 'projects/x/packages/a/tsconfig.json',
    'packages/b/tsconfig.json': 'projects/x/packages/b/tsconfig.json',
    'packages/shared/tsconfig.json': 'packages/shared/tsconfig.json',
    'internal/util/tsconfig.json': 'packages/util/tsconfig.json',
    'tsconfig.json': 'projects/x/tsconfig.json',
  });

  it('re-points a relative extends across the stripped root, keeping comments', () => {
    const out = transform(
      {
        privatePath: 'projects/x/packages/a/tsconfig.json',
        publicPath: 'packages/a/tsconfig.json',
        content:
          '{\n  // why\n  "extends": "../../../../tsconfig.base.json",\n  "compilerOptions": {}\n}\n',
      },
      resolver,
    );
    expect(out).toBe(
      '{\n  // why\n  "extends": "../../tsconfig.base.json",\n  "compilerOptions": {}\n}\n',
    );
  });

  it('re-points extensionless extends and extends arrays while leaving package specifiers alone', () => {
    const extensionless = transform(
      {
        privatePath: 'projects/x/packages/a/tsconfig.build.json',
        publicPath: 'packages/a/tsconfig.build.json',
        content: '{ "extends": "../../../../tsconfig.base" }',
      },
      resolver,
    );
    expect(extensionless).toBe('{ "extends": "../../tsconfig.base" }');

    const extendsArray = transform(
      {
        privatePath: 'projects/x/packages/a/tsconfig.json',
        publicPath: 'packages/a/tsconfig.json',
        content: '{ "extends": ["../../../../tsconfig.base.json", "@tsconfig/node24"] }',
      },
      resolver,
    );
    expect(extendsArray).toBe('{ "extends": ["../../tsconfig.base.json", "@tsconfig/node24"] }');
  });

  it('re-points directory and file references across moved roots', () => {
    const out = transform(
      {
        privatePath: 'projects/x/tsconfig.json',
        publicPath: 'tsconfig.json',
        content:
          '{ "files": [], "references": [{ "path": "../../packages/shared" }, { "path": "../../packages/util/tsconfig.json" }, { "path": "./packages/a" }] }',
      },
      resolver,
    );
    expect(out).toBe(
      '{ "files": [], "references": [{ "path": "./packages/shared" }, { "path": "./internal/util/tsconfig.json" }, { "path": "./packages/a" }] }',
    );
  });

  it('fails when the target is not ejected', () => {
    expect(() =>
      transform(
        {
          privatePath: 'projects/x/packages/a/tsconfig.json',
          publicPath: 'packages/a/tsconfig.json',
          content: '{ "extends": "../../../../nope.json" }',
        },
        resolver,
      ),
    ).toThrow(/nope\.json is referenced but not ejected/);
  });

  it('leaves package specifiers and non-tsconfig files untouched', () => {
    const packageExtends = {
      privatePath: 'projects/x/packages/a/tsconfig.json',
      publicPath: 'packages/a/tsconfig.json',
      content: '{ "extends": "@tsconfig/node24" }',
    };
    expect(transform(packageExtends, resolver)).toBe(packageExtends.content);

    const nonTsconfig = {
      privatePath: 'projects/x/packages/a/other.json',
      publicPath: 'packages/a/other.json',
      content: '{ "extends": "../../../../tsconfig.base.json" }',
    };
    expect(transform(nonTsconfig, resolver)).toBe(nonTsconfig.content);
  });
});
