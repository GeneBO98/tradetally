// scripts/backup.sh and scripts/restore.sh read DB settings from .env. They
// used to source it as shell, which died on PRICE_HISTORY_BACKFILL_CRON=30 2 * * *
// and executed anything in the file. backup.sh also archived EMAIL_PASS,
// *_SECRET_KEY, OAUTH_PRIVATE_KEY and tokens in plain text.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '../../..');

function extractFunction(script, name) {
  const text = fs.readFileSync(path.join(repoRoot, 'scripts', script), 'utf8');
  const start = text.indexOf(`${name}() {`);
  const end = text.indexOf('\n}\n', start);
  if (start === -1 || end === -1) throw new Error(`${name} not found in ${script}`);
  return text.slice(start, end + 2);
}

function extractMaskProgram() {
  const text = fs.readFileSync(path.join(repoRoot, 'scripts/backup.sh'), 'utf8');
  const match = text.match(/awk '\n([\s\S]*?)\n\s*' "\$file"/);
  if (!match) throw new Error('mask awk program not found');
  return match[1];
}

describe('backup/restore scripts read .env safely', () => {
  let dir;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-backup-scripts-'));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function readDbSettings(script, envText) {
    const envFile = path.join(dir, `${script}.env`);
    fs.writeFileSync(envFile, envText);
    const program = `set -e\n${extractFunction(script, 'read_env_file')}\nread_env_file "$1"\nprintf '%s|' "$DB_HOST" "$DB_PORT" "$DB_USER" "$DB_PASSWORD" "$DB_NAME"`;
    return execFileSync('bash', ['-c', program, 'bash', envFile], { encoding: 'utf8' }).split('|').slice(0, 5);
  }

  test.each(['backup.sh', 'restore.sh'])('%s parses a stock .env.example and an unquoted cron value', (script) => {
    const stock = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
    const legacy = `${stock}\nPRICE_HISTORY_BACKFILL_CRON=30 2 * * *\n`;
    expect(readDbSettings(script, legacy)).toEqual(['postgres', '5432', 'trader', 'trader_password', 'tradetally']);
  });

  test.each(['backup.sh', 'restore.sh'])('%s handles quotes and comments and never executes values', (script) => {
    const marker = path.join(dir, `${script}.executed`);
    const values = readDbSettings(script, [
      `EVIL=$(touch ${marker})`,
      'export DB_USER="trader one"',
      "DB_PASSWORD='p@ss $word #x'",
      'DB_PORT=6543   # note',
      'DB_HOST=db.local\r'
    ].join('\n'));
    expect(values.slice(0, 4)).toEqual(['db.local', '6543', 'trader one', 'p@ss $word #x']);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('backup.sh masks secrets in archived .env files', () => {
  test('masks anything that looks secret and keeps the rest', () => {
    const input = [
      'DB_PASSWORD=trader_password',
      'EMAIL_PASS=hunter2',
      'ALPACA_API_SECRET_KEY=abc',
      'ALPACA_API_KEY_ID=key-id',
      'OAUTH_PRIVATE_KEY=-----BEGIN',
      'TELEGRAM_BOT_TOKEN=123:abc',
      'BROKER_ENCRYPTION_KEY=deadbeef',
      '# STRIPE_SECRET_KEY=sk_live_real',
      'OAUTH_PRIVATE_KEY_PATH=/keys/private.pem',
      'FINNHUB_API_KEY=',
      'INSTANCE_NAME=TradeTally',
      'PRICE_HISTORY_BACKFILL_CRON="30 2 * * *"'
    ].join('\n');
    const output = execFileSync('awk', [extractMaskProgram()], { input, encoding: 'utf8' }).trim().split('\n');
    expect(output).toEqual([
      'DB_PASSWORD=***MASKED***',
      'EMAIL_PASS=***MASKED***',
      'ALPACA_API_SECRET_KEY=***MASKED***',
      'ALPACA_API_KEY_ID=***MASKED***',
      'OAUTH_PRIVATE_KEY=***MASKED***',
      'TELEGRAM_BOT_TOKEN=***MASKED***',
      'BROKER_ENCRYPTION_KEY=***MASKED***',
      '# STRIPE_SECRET_KEY=***MASKED***',
      'OAUTH_PRIVATE_KEY_PATH=/keys/private.pem',
      'FINNHUB_API_KEY=',
      'INSTANCE_NAME=TradeTally',
      'PRICE_HISTORY_BACKFILL_CRON="30 2 * * *"'
    ]);
  });
});

describe('env templates quote cron values', () => {
  test.each(['.env.example', '.env.example.native', 'backend/.env.example'])('%s', (template) => {
    const text = fs.readFileSync(path.join(repoRoot, template), 'utf8');
    const unquoted = text.split('\n').filter((line) => /^#?\s*[A-Z_]+_CRON=[^"]/.test(line));
    expect(unquoted).toEqual([]);
  });
});
