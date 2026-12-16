// 실행: node --test infra/access-log.test.mjs  (infra는 workspace 패키지가 아니라 turbo test에 들어가지 않는다)
// 예시 IP는 문서용 대역(RFC 5737 192.0.2.0/24·203.0.113.0/24)만 쓴다
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { viewerIp } = require('./access-log.cjs'); // http.Server.prototype.emit을 고친다

/** Next(base-server.js)처럼 처리 중 X-Forwarded-For를 소켓 주소로 채운 뒤 응답한다 */
const server = http.createServer((req, res) => {
  req.headers['x-forwarded-for'] ??= req.socket.remoteAddress;
  res.end('ok');
});
let port;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(() => server.close());

/** 요청 하나를 보내고 그 요청의 access 줄을 돌려준다 */
async function requestLine(path, headers) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = function captureWrite(chunk, ...rest) {
    if (typeof chunk === 'string' && chunk.startsWith('{"log":"access"')) {
      lines.push(JSON.parse(chunk));
      return true;
    }
    return write.call(this, chunk, ...rest);
  };
  try {
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
    });
    // finish는 응답을 다 보낸 뒤 서버 쪽에서 온다
    for (let i = 0; i < 50 && lines.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  } finally {
    process.stdout.write = write;
  }
  assert.equal(lines.length, 1);
  return lines[0];
}

describe('access-log', () => {
  it('CloudFront 헤더 없는 내부 요청(LWA readiness check)은 처리 중 XFF가 채워져도 ip null', async () => {
    const line = await requestLine('/', {});
    assert.equal(line.m, 'GET');
    assert.equal(line.p, '/');
    assert.equal(line.s, 200);
    assert.equal(line.ip, null);
    assert.equal(line.ua, null);
  });

  it('CloudFront-Viewer-Address가 있으면 그 주소(포트 뗌)', async () => {
    const line = await requestLine('/', {
      'cloudfront-viewer-address': '203.0.113.5:443',
      'x-forwarded-for': '192.0.2.9',
      'user-agent': 'test-agent',
    });
    assert.equal(line.ip, '203.0.113.5');
    assert.equal(line.ua, 'test-agent');
  });

  it('X-Forwarded-For만 있으면 요청 시점 첫 값, 쿼리 문자열은 남기지 않는다', async () => {
    const line = await requestLine('/api/analyze?q=secret', { 'x-forwarded-for': '192.0.2.7, 203.0.113.1' });
    assert.equal(line.ip, '192.0.2.7');
    assert.equal(line.p, '/api/analyze');
    assert.ok(!JSON.stringify(line).includes('secret'));
  });
});

describe('viewerIp', () => {
  it('IPv6 CloudFront-Viewer-Address는 마지막 콜론 뒤 포트만 뗀다', () => {
    assert.equal(viewerIp({ 'cloudfront-viewer-address': '2001:db8::1:443' }), '2001:db8::1');
  });
  it('헤더가 없으면 null', () => {
    assert.equal(viewerIp({}), null);
  });
});
