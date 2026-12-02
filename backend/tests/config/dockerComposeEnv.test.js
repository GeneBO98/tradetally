// Guards against docker-compose silently dropping settings documented in the
// root .env.example (it used to have no env_file and an incomplete
// `environment:` block, so values set in .env never reached the container).
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '../../..');

// Explicit entries that intentionally ignore the .env value.
const PINNED_KEYS = {
  DB_HOST: 'postgres', // the compose postgres service, never localhost
  DB_PORT: '5432',
  APNS_KEY_PATH: '/run/secrets/tradetally-apns-key.p8' // host path is mounted here
};

function readRepoFile(name) {
  return fs.readFileSync(path.join(repoRoot, name), 'utf8');
}

function parseEnvExample(text) {
  const active = new Set();
  const commented = new Set();
  for (const line of text.split('\n')) {
    let match = line.match(/^([A-Z][A-Z0-9_]*)=/);
    if (match) {
      active.add(match[1]);
      continue;
    }
    match = line.match(/^#\s*([A-Z][A-Z0-9_]*)=/);
    if (match) commented.add(match[1]);
  }
  for (const key of active) commented.delete(key);
  return { active, commented };
}

// Minimal reader for one service block: its env_file paths and its
// `environment:` mapping (KEY: value lines).
function readService(composeText, serviceName) {
  const lines = composeText.split('\n');
  const start = lines.findIndex((line) => line === `  ${serviceName}:`);
  if (start === -1) throw new Error(`service ${serviceName} not found`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {0,2}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start + 1, end);

  const envFiles = [];
  const environment = {};
  let section = null;
  for (const line of block) {
    const sectionMatch = line.match(/^ {4}([a-z_]+):\s*(.*)$/);
    if (sectionMatch) {
      section = sectionMatch[1];
      if (section === 'env_file' && sectionMatch[2]) envFiles.push({ path: sectionMatch[2].trim(), required: true });
      continue;
    }
    if (section === 'env_file') {
      const pathMatch = line.match(/^ {6}- (?:path:\s*)?(\S+)\s*$/);
      if (pathMatch) envFiles.push({ path: pathMatch[1], required: !/path:/.test(line) });
      const requiredMatch = line.match(/^ {8}required:\s*(\S+)/);
      if (requiredMatch && envFiles.length) envFiles[envFiles.length - 1].required = requiredMatch[1] !== 'false';
    }
    if (section === 'environment') {
      const entry = line.match(/^ {6}([A-Z][A-Z0-9_]*):\s*(.*)$/);
      if (entry) environment[entry[1]] = entry[2].trim();
    }
  }
  return { envFiles, environment };
}

describe('docker-compose passes .env.example settings to the app container', () => {
  const { active, commented } = parseEnvExample(readRepoFile('.env.example'));

  test('the .env.example parser found the documented keys', () => {
    expect(active.size).toBeGreaterThan(100);
    expect(active.has('FINNHUB_API_KEY')).toBe(true);
    expect(commented.has('IMPORT_RATE_LIMIT_MAX')).toBe(true);
  });

  describe.each([
    ['docker-compose.yaml', 'app'],
    ['docker-compose.dev.yaml', 'app'],
    ['docker-compose.dev2.yaml', 'tradetally']
  ])('%s', (file, serviceName) => {
    const service = readService(readRepoFile(file), serviceName);

    test('loads .env through env_file without requiring it to exist', () => {
      // Covers every .env key, including commented-out .env.example options
      // (IMPORT_RATE_LIMIT_*, MCP_*) and settings documented elsewhere.
      expect(service.envFiles).toContainEqual({ path: '.env', required: false });
    });

    test('explicit entries read their own variable unless intentionally pinned', () => {
      for (const [key, value] of Object.entries(service.environment)) {
        if (PINNED_KEYS[key] !== undefined) continue;
        expect({ key, value }).toEqual({ key, value: expect.stringContaining(`\${${key}`) });
      }
    });
  });

  test('docker-compose.yaml lists every active .env.example key explicitly', () => {
    // Explicit entries also reach the container when there is no .env file
    // (variables from the shell or a stack UI), so a new .env.example key
    // must be added here too.
    const { environment } = readService(readRepoFile('docker-compose.yaml'), 'app');
    const missing = [...active].filter((key) => environment[key] === undefined);
    expect(missing).toEqual([]);
  });

  test('pinned keys keep their in-container values', () => {
    const { environment } = readService(readRepoFile('docker-compose.yaml'), 'app');
    for (const [key, value] of Object.entries(PINNED_KEYS)) {
      expect(environment[key]).toBe(value);
    }
  });
});
