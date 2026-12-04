/**
 * Test runs stay on this machine:
 *  - tests/setup.ts removes outside-service settings (storage, e-mail, AI
 *    provider credentials) and uses fixed synthetic secrets, whatever the
 *    shell or a local .env holds;
 *  - the API refuses to start in test mode with a storage, e-mail or AI
 *    configuration that points outside this machine;
 *  - the demo seed never prints its password;
 *  - every npx call in CI workflows, package scripts and the iOS CI scripts
 *    runs a tool that is installed from package-lock.json (or says
 *    --no-install), so nothing is downloaded on the fly.
 * All credential-looking values below are obviously fake fixtures.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { isLoopbackHost, isLoopbackUrl, testModeIsolationErrors } from '../src/utils/test-isolation';
import { SYNTHETIC_TEST_SETTINGS } from './support/test-environment';

const apiRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(apiRoot, '../..');

describe('test-mode isolation rules', () => {
  const isolated = { storageDriver: 'local', s3Endpoint: '', smtpHost: '', aiProvider: 'fake' };

  it('accepts local storage, no SMTP and the fake AI provider', () => {
    expect(testModeIsolationErrors(isolated)).toEqual([]);
  });

  it('accepts an S3-compatible server on this machine (e.g. a local MinIO)', () => {
    for (const endpoint of ['http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000']) {
      expect(testModeIsolationErrors({ ...isolated, storageDriver: 's3', s3Endpoint: endpoint })).toEqual([]);
    }
  });

  it('refuses s3 storage without an endpoint (AWS) or with a remote endpoint', () => {
    for (const endpoint of ['', 'https://fixture-account.r2.example.invalid', 'http://10.0.0.5:9000', 'not a url',
      'http://localhost.example.invalid', 'ftp://127.0.0.1']) {
      const errors = testModeIsolationErrors({ ...isolated, storageDriver: 's3', s3Endpoint: endpoint });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^STORAGE_DRIVER=s3 needs S3_ENDPOINT on this machine/);
      if (endpoint) expect(errors[0]).not.toContain(endpoint);
    }
  });

  it('refuses a remote SMTP host and the real AI provider', () => {
    expect(testModeIsolationErrors({ ...isolated, smtpHost: 'smtp.fixture.invalid' })[0]).toMatch(/^SMTP_HOST must be empty/);
    expect(testModeIsolationErrors({ ...isolated, smtpHost: '127.0.0.1' })).toEqual([]);
    expect(testModeIsolationErrors({ ...isolated, aiProvider: 'anthropic' })[0]).toMatch(/anthropic is not allowed in test mode/);
    expect(isLoopbackHost('LOCALHOST')).toBe(true);
    expect(isLoopbackUrl('https://127.0.0.1:1/x')).toBe(true);
  });
});

describe('the API environment refuses to load in test mode with an outside configuration', () => {
  const NAMES = ['NODE_ENV', 'STORAGE_DRIVER', 'S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY', 'SMTP_HOST', 'DAILY_REPORT_AI_PROVIDER'];
  const FAKE_SECRET = 'fixture-secret-access-key-not-real';

  function loadEnvWith(overrides: Record<string, string>): Error | null {
    const saved = Object.fromEntries(NAMES.map((k) => [k, process.env[k]]));
    try {
      Object.assign(process.env, overrides);
      let error: Error | null = null;
      jest.isolateModules(() => {
        try {
          require('../src/utils/env');
        } catch (err) {
          error = err as Error;
        }
      });
      return error;
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  const remoteS3 = {
    NODE_ENV: 'test', STORAGE_DRIVER: 's3', S3_ENDPOINT: 'https://fixture-account.r2.example.invalid',
    S3_BUCKET: 'fixture-bucket', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'FIXTUREACCESSKEYID', S3_SECRET_ACCESS_KEY: FAKE_SECRET,
  };

  it('refuses remote object storage, naming variables only', () => {
    const err = loadEnvWith(remoteS3);
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/^Refusing to start in test mode: STORAGE_DRIVER=s3 needs S3_ENDPOINT on this machine/);
    expect(err!.message).not.toContain(FAKE_SECRET);
    expect(err!.message).not.toContain('fixture-account');
  });

  it('refuses a remote SMTP host and the real AI provider', () => {
    expect(loadEnvWith({ NODE_ENV: 'test', SMTP_HOST: 'smtp.fixture.invalid' })?.message).toMatch(/SMTP_HOST must be empty/);
    expect(loadEnvWith({ NODE_ENV: 'test', DAILY_REPORT_AI_PROVIDER: 'anthropic' })?.message).toMatch(/anthropic is not allowed/);
  });

  it('control: the same storage settings load outside test mode (development is unchanged)', () => {
    expect(loadEnvWith({ ...remoteS3, NODE_ENV: 'development' })).toBeNull();
  });

  it('control: test mode with local storage loads', () => {
    expect(loadEnvWith({ NODE_ENV: 'test', STORAGE_DRIVER: 'local' })).toBeNull();
  });
});

describe('tests/setup.ts removes outside-service settings (child process)', () => {
  const tsxCli = require.resolve('tsx/cli', { paths: [apiRoot] });

  it('a shell full of storage, e-mail and AI credentials reaches the tests as synthetic local settings', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // Accepted by the database guard; never connected to (setup does not connect).
      TEST_DATABASE_URL: 'postgresql://probe:probe@127.0.0.1:1/isolation_probe_test',
      TEST_DATABASE_CONFIRM: 'isolation_probe_test',
      NODE_ENV: 'development',
      STORAGE_DRIVER: 's3',
      S3_ENDPOINT: 'https://fixture-account.r2.example.invalid',
      S3_BUCKET: 'fixture-bucket',
      S3_REGION: 'auto',
      S3_ACCESS_KEY_ID: 'FIXTUREACCESSKEYID',
      S3_SECRET_ACCESS_KEY: 'fixture-secret-access-key-not-real',
      AWS_SECRET_ACCESS_KEY: 'fixture-aws-secret-not-real',
      SMTP_HOST: 'smtp.fixture.invalid',
      SMTP_PASS: 'fixture-smtp-password-not-real',
      ANTHROPIC_API_KEY: 'fixture-ai-key-not-real',
      DAILY_REPORT_AI_PROVIDER: 'anthropic',
      JWT_SECRET: 'fixture-jwt-secret-from-the-shell-not-real-000',
      DEV_PRINT_ACCOUNT_LINKS: 'true',
    };
    const r = spawnSync(process.execPath, [tsxCli, 'tests/support/guard-probe.ts', 'isolation'], {
      cwd: apiRoot, env, encoding: 'utf8', timeout: 90_000,
    });
    const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    const line = output.split(/\r?\n/).find((l) => l.startsWith('PROBE: isolation '));
    expect({ status: r.status, line: line ?? output.slice(0, 600) }).toEqual({ status: 0, line: expect.any(String) });
    const report = JSON.parse(line!.slice('PROBE: isolation '.length)) as { outside: string[]; synthetic: string[] };
    expect(report.outside).toEqual([]);
    expect(report.synthetic.sort()).toEqual(Object.keys(SYNTHETIC_TEST_SETTINGS).sort());
    expect(output).not.toMatch(/fixture-[a-z-]*not-real/);
  }, 100_000);
});

describe('the demo seed never prints its password', () => {
  it('no console call in prisma/seed.ts contains the demo password literal', () => {
    const seed = fs.readFileSync(path.join(apiRoot, 'prisma/seed.ts'), 'utf8');
    const literals = [...seed.matchAll(/bcrypt\.hash\((['"`])(.+?)\1/g)].map((m) => m[2]);
    expect(literals.length).toBeGreaterThan(0);
    const consoleLines = seed.split(/\r?\n/)
      .map((text, i) => ({ text, line: i + 1 }))
      .filter(({ text }) => /console\.(log|info|warn|error)\(/.test(text));
    expect(consoleLines.length).toBeGreaterThan(5);
    // Line numbers only: a failure message must not repeat the password.
    const printing = consoleLines
      .filter(({ text }) => literals.some((pw) => text.includes(pw)))
      .map(({ line }) => `prisma/seed.ts:${line}`);
    expect(printing).toEqual([]);
  });
});

// ── No unpinned npx ─────────────────────────────────────────────────────────

/** Tool names provided by the installed dependency tree (package-lock.json `bin` fields). */
function installedBins(): Set<string> {
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { bin?: Record<string, string> | string; name?: string }>;
  };
  const bins = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!entry.bin) continue;
    if (typeof entry.bin === 'string') bins.add((entry.name ?? key.split('node_modules/').pop() ?? '').split('/').pop()!);
    else Object.keys(entry.bin).forEach((b) => bins.add(b));
  }
  return bins;
}

/** npx calls that would download a package: not --no-install and not an installed tool. */
function unpinnedNpxCalls(text: string, bins: Set<string>): string[] {
  const found: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(#|\/\/).*$/, '');
    for (const m of line.matchAll(/(?:^|[\s"'`;&|(])npx((?:\s+--?[\w-]+(?:=\S+)?)*)\s+([@\w][\w@./:-]*)/g)) {
      const flags = m[1] ?? '';
      if (/--no-install\b|--no\b|--offline\b/.test(flags)) continue;
      const spec = m[2]!;
      const name = spec.startsWith('@') ? spec.split('@').slice(0, 2).join('@') : spec.split('@')[0]!;
      const tool = name.split('/').pop()!;
      if (!bins.has(tool) || spec.slice(name.length).startsWith('@')) found.push(`npx${flags} ${spec}`.trim());
    }
  }
  return found;
}

describe('no unpinned npx in CI, package scripts or CI shell scripts', () => {
  const bins = installedBins();

  function filesToCheck(): string[] {
    const list: string[] = [];
    const wf = path.join(repoRoot, '.github/workflows');
    fs.readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)).forEach((f) => list.push(path.join(wf, f)));
    list.push(path.join(repoRoot, 'package.json'));
    for (const pkg of fs.readdirSync(path.join(repoRoot, 'packages'))) {
      const p = path.join(repoRoot, 'packages', pkg, 'package.json');
      if (fs.existsSync(p)) list.push(p);
    }
    const iosCi = path.join(repoRoot, 'packages/mobile/ios-ci');
    if (fs.existsSync(iosCi)) {
      fs.readdirSync(iosCi).filter((f) => /\.(sh|mjs|cjs|js)$/.test(f)).forEach((f) => list.push(path.join(iosCi, f)));
    }
    return list;
  }

  it('the detector flags downloads and accepts installed tools (fixtures)', () => {
    const fixture = [
      'run: npx prisma migrate deploy',
      'run: npx --yes some-uninstalled-tool-fixture build',
      'run: npx jest@30 --ci',
      'run: npx --no-install some-uninstalled-tool-fixture',
      '# npx commented-out-fixture',
      '"x": "npx tsc --noEmit"',
    ].join('\n');
    expect(unpinnedNpxCalls(fixture, bins)).toEqual(['npx --yes some-uninstalled-tool-fixture', 'npx jest@30']);
    expect(bins.has('prisma') && bins.has('jest') && bins.has('tsc') && bins.has('tsx')).toBe(true);
  });

  it('every npx call in the repository runs an installed tool', () => {
    const files = filesToCheck();
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.flatMap((f) =>
      unpinnedNpxCalls(fs.readFileSync(f, 'utf8'), bins).map((c) => `${path.relative(repoRoot, f)}: ${c}`));
    expect(offenders).toEqual([]);
  });
});
