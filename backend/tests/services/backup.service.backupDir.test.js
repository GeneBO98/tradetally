jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('archiver', () => jest.fn());

const fs = require('fs');
const path = require('path');

describe('backup directory resolution', () => {
  const original = process.env.BACKUP_DIR;
  const defaultDir = path.resolve(__dirname, '../../src/data/backups');

  afterEach(() => {
    if (original === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = original;
  });

  function loadBackupDir() {
    let dir;
    jest.isolateModules(() => {
      dir = require('../../src/services/backup.service').backupDir;
    });
    return dir;
  }

  test('falls back to backend/src/data/backups when BACKUP_DIR is unset', () => {
    delete process.env.BACKUP_DIR;
    expect(loadBackupDir()).toBe(defaultDir);
  });

  test('falls back when BACKUP_DIR is blank', () => {
    process.env.BACKUP_DIR = '';
    expect(loadBackupDir()).toBe(defaultDir);
  });

  test('uses an explicit BACKUP_DIR', () => {
    process.env.BACKUP_DIR = '/var/backups/tradetally';
    expect(loadBackupDir()).toBe(path.resolve('/var/backups/tradetally'));
  });

  test('native env templates do not set a Docker-only BACKUP_DIR', () => {
    for (const template of ['../../.env.example', '../../../.env.example.native']) {
      const text = fs.readFileSync(path.resolve(__dirname, template), 'utf8');
      expect(text).not.toMatch(/^BACKUP_DIR=\/app\//m);
    }
  });
});
