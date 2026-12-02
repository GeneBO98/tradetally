'use strict';

// zapier-platform-core wraps http(s).request once per process for request
// logging and keeps the first function it saw. Jest gives every test file a
// fresh nock but shares Node's core modules, so from the second file on the
// wrapper would call a stale request function and bypass nock (real network).
// Marking the modules as already patched keeps nock in charge for every file.
require('http').patchedByZapier = true;
require('https').patchedByZapier = true;

const nock = require('nock');

beforeAll(() => nock.disableNetConnect());
afterEach(() => {
  const pending = nock.pendingMocks();
  nock.cleanAll();
  if (pending.length > 0) {
    throw new Error(`Unused HTTP mocks: ${pending.join(', ')}`);
  }
});
afterAll(() => nock.enableNetConnect());
