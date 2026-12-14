'use strict';
import request from 'supertest';
import { expect } from 'chai';
import ServerMock from 'mock-http-server';
import app from '../app.js';

describe('format=xml responses', function() {
  var BASE_IFRAMELY_SERVER_URL = 'http://localhost:' + process.env.PORT;
  var TARGET_MOCKED_SERVER_PORT = 9011;
  var TARGET_MOCKED_SERVER_BASEURL = 'http://localhost:' + TARGET_MOCKED_SERVER_PORT;

  var targetMockedServer = new ServerMock({ host: '127.0.0.1', port: TARGET_MOCKED_SERVER_PORT });
  var server;

  beforeEach(function(done) {
    server = app.listen(process.env.PORT, function() {
      targetMockedServer.start(done);
    });
  });

  afterEach(function(done) {
    server.close(function() {
      targetMockedServer.stop(done);
    });
  });

  it('returns XML for error responses when format=xml', function(done) {
    targetMockedServer.on({
      method: 'GET',
      path: '/test404',
      reply: {
        status: 404
      }
    });

    var url = TARGET_MOCKED_SERVER_BASEURL + '/test404';
    request(BASE_IFRAMELY_SERVER_URL)
        .get('/iframely?url=' + url + '&format=xml')
        .end(function(err, res) {
          expect(res.statusCode).to.equal(404);
          expect(res.headers['content-type']).to.match(/xml/);
          expect(res.text).to.include('<error>');
          expect(res.text).to.include('<code>404</code>');
          expect(res.text).to.include('Page not found');
          done(err);
        });
  });

  it('returns XML for oembed when format=xml', function(done) {
    targetMockedServer.on({
      method: 'GET',
      path: '/oembed-page',
      reply: {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><meta property="og:title" content="Hello"><meta property="og:type" content="website"></head><body>Hi</body></html>'
      }
    });

    var url = TARGET_MOCKED_SERVER_BASEURL + '/oembed-page';
    request(BASE_IFRAMELY_SERVER_URL)
        .get('/oembed?url=' + url + '&format=xml')
        .end(function(err, res) {
          expect(res.statusCode).to.equal(200);
          expect(res.headers['content-type']).to.match(/xml/);
          expect(res.text).to.include('<oembed>');
          done(err);
        });
  });
});
