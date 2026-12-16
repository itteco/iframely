'use strict';
import request from 'supertest';
import { expect } from 'chai';
import ServerMock from 'mock-http-server';
import app from '../app.js';
import { jsonToXml } from '../utils.js';

describe('format=xml responses', function() {
  var TARGET_MOCKED_SERVER_PORT = 9011;
  var TARGET_MOCKED_SERVER_BASEURL = 'http://localhost:' + TARGET_MOCKED_SERVER_PORT;

  var targetMockedServer = new ServerMock({ host: '127.0.0.1', port: TARGET_MOCKED_SERVER_PORT });

  beforeEach(function(done) {
    targetMockedServer.start(done);
  });

  afterEach(function(done) {
    targetMockedServer.stop(done);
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
    request(app)
        .get('/iframely?url=' + url + '&format=xml')
        .end(function(err, res) {
          if (err) return done(err);
          expect(res.statusCode).to.equal(404);
          expect(res.headers['content-type']).to.match(/xml/);
          expect(res.text).to.include('<error>');
          expect(res.text).to.include('<code>404</code>');
          expect(res.text).to.include('Page not found');
          done();
        });
  });

  it('returns XML for oembed when format=xml', function(done) {
    targetMockedServer.on({
      method: 'GET',
      path: '/oembed-page',
      reply: {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><meta property="og:title" content="Hello &amp; &lt;World&gt;"><meta property="og:type" content="website"></head><body>Hi</body></html>'
      }
    });

    var url = TARGET_MOCKED_SERVER_BASEURL + '/oembed-page';
    request(app)
        .get('/oembed?url=' + url + '&format=xml')
        .end(function(err, res) {
          if (err) return done(err);
          expect(res.statusCode).to.equal(200);
          expect(res.headers['content-type']).to.match(/xml/);
          expect(res.text).to.match(/^<\?xml version="1\.0" encoding="utf-8" standalone="yes"\?>/);
          expect(res.text).to.include('<oembed>');
          // Values are escaped (`escape: true`).
          expect(res.text).to.include('<title>Hello &amp; &lt;World&gt;</title>');
          done();
        });
  });

  it('writes each array item as its own element', function() {
    var xml = jsonToXml({ error: { messages: ['a & b', 'c'] } });
    expect(xml).to.include('<messages><message>a &amp; b</message><message>c</message></messages>');
  });

  it('skips empty values', function() {
    var xml = jsonToXml({ oembed: { title: undefined, author: null, width: 0, type: 'link' } });
    expect(xml).to.include('<oembed><width>0</width><type>link</type></oembed>');
  });
});
