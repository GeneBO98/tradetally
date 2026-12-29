// jest.config.js maps `supertest` to this file.
//
// supertest opens the app on a random port on every address (`::`) but connects
// to 127.0.0.1. macOS lets another program hold that same port on 127.0.0.1, and
// it then answers instead of the app, so tests fail now and then with a stray
// 401 or 404. Connecting to ::1 reaches the server supertest just opened.
const request = require('supertest/index.js');

const { serverAddress } = request.Test.prototype;
request.Test.prototype.serverAddress = function (app, path) {
  const url = serverAddress.call(this, app, path);
  return app.address().address === '::' ? url.replace('//127.0.0.1:', '//[::1]:') : url;
};

module.exports = request;
