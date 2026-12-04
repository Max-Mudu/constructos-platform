'use strict';
// Public-key encryption of backup files with age (recommended) or GnuPG.
// Encryption needs only the public key file, so the server that makes the backups cannot read
// them again. Decryption needs the private key file and is done on a trusted machine.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], ...options });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => reject(new Error(`cannot start ${cmd}: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err.trim()}`))));
  });
}

function tool(env = process.env) {
  const t = env.ENCRYPT_TOOL || 'age';
  if (t !== 'age' && t !== 'gpg') throw new Error('ENCRYPT_TOOL must be age or gpg');
  return t;
}

const extension = (env = process.env) => tool(env); // .age or .gpg

function publicKeyFile(env = process.env) {
  const file = env.ENCRYPT_PUBLIC_KEY_FILE;
  if (!file) throw new Error('ENCRYPT_PUBLIC_KEY_FILE is not set');
  const text = fs.readFileSync(file, 'latin1');
  if (/AGE-SECRET-KEY-|PRIVATE KEY/.test(text)) {
    throw new Error('ENCRYPT_PUBLIC_KEY_FILE holds a private key: keep the private key off this machine');
  }
  return file;
}

/** GnuPG of Git for Windows (used only in rehearsals) wants /c/... for its home directory. */
const gpgPath = (p) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).split(path.sep).join('/') : p);

/** A throwaway GnuPG home, so neither a keyring nor an agent of the account is used. */
async function withGpgHome(work) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosg-'));
  fs.chmodSync(home, 0o700);
  try { return await work({ ...process.env, GNUPGHOME: gpgPath(home) }); } finally {
    await run('gpgconf', ['--kill', 'all'], { env: { ...process.env, GNUPGHOME: gpgPath(home) } }).catch(() => undefined);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function encryptFile(from, to) {
  const pub = publicKeyFile();
  if (tool() === 'age') await run('age', ['--encrypt', '-R', pub, '-o', to, from]);
  else await withGpgHome((env) => run('gpg', ['--batch', '--yes', '--no-tty', '--trust-model', 'always', '--compress-algo', 'none', '--recipient-file', pub, '--output', to, '--encrypt', from], { env }));
  if (!fs.existsSync(to) || fs.statSync(to).size === 0) throw new Error('encryption produced no output');
}

/**
 * Returns a decrypt(from, to) function plus close(). The private key file comes from
 * DECRYPT_IDENTITY_FILE and must be usable without a prompt, because many files are decrypted.
 * GnuPG: the passphrase, if any, is read from DECRYPT_PASSPHRASE_FILE. age: use an identity file
 * without a passphrase, kept on encrypted removable media or decrypted into a private temporary
 * place for the restore (see docs/BACKUP-RESTORE.md).
 */
async function openDecryptor() {
  const id = process.env.DECRYPT_IDENTITY_FILE;
  if (!id) throw new Error('DECRYPT_IDENTITY_FILE is not set');
  if (!fs.existsSync(id)) throw new Error('DECRYPT_IDENTITY_FILE does not exist');
  if (tool() === 'age') {
    return {
      decrypt: (from, to) => run('age', ['--decrypt', '-i', id, '-o', to, from]),
      close: async () => undefined,
    };
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosg-'));
  fs.chmodSync(home, 0o700);
  const env = { ...process.env, GNUPGHOME: gpgPath(home) };
  const close = async () => {
    await run('gpgconf', ['--kill', 'all'], { env }).catch(() => undefined);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try { await run('gpg', ['--batch', '--no-tty', '--import', id], { env }); } catch (err) { await close(); throw err; }
  // A key without a passphrase still needs an (empty) answer; DECRYPT_PASSPHRASE_FILE holds a real one.
  const pass = process.env.DECRYPT_PASSPHRASE_FILE ? ['--passphrase-file', process.env.DECRYPT_PASSPHRASE_FILE] : ['--passphrase-fd', '0'];
  // One decryption at a time, and a refusal by the key agent is tried again: with GnuPG for
  // Windows (used for the rehearsal) a fresh agent sometimes refuses a key it has just imported.
  const once = async (from, to) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run('gpg', ['--batch', '--yes', '--no-tty', '--pinentry-mode', 'loopback', ...pass, '--output', to, '--decrypt', from], { env });
      } catch (err) {
        if (attempt >= 5 || !/Bad secret key|agent/i.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
  };
  let queue = Promise.resolve();
  const decrypt = (from, to) => {
    const next = queue.then(() => once(from, to));
    queue = next.catch(() => undefined);
    return next;
  };
  return { decrypt, close };
}

module.exports = { encryptFile, openDecryptor, extension, publicKeyFile, gpgPath };
