// 실행: node --test infra/exempt-ips.test.mjs  (infra는 workspace 패키지가 아니라 turbo test에 들어가지 않는다)
// 예시 IP는 문서용 대역(RFC 5737 192.0.2.0/24·198.51.100.0/24, RFC 3849 2001:db8::/32)만 쓴다
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyExemptOps, isValidIp, parseCurrentList, parseExemptArgs, summarize } from './exempt-ips.mjs';

describe('isValidIp', () => {
  it('IPv4: 각 옥텟 0~255', () => {
    assert.ok(isValidIp('192.0.2.1'));
    assert.ok(isValidIp('0.0.0.0'));
    assert.ok(isValidIp('255.255.255.255'));
    assert.ok(!isValidIp('256.0.2.1'));
    assert.ok(!isValidIp('192.0.2'));
    assert.ok(!isValidIp('192.0.2.1.5'));
    assert.ok(!isValidIp('192.0.2.01'));
    assert.ok(!isValidIp('a.b.c.d'));
  });
  it('IPv6: 콜론이 있는 16진수 꼴', () => {
    assert.ok(isValidIp('2001:db8::1'));
    assert.ok(isValidIp('2001:0db8:0000:0000:0000:0000:0000:0001'));
    assert.ok(isValidIp('::1'));
    assert.ok(isValidIp('::ffff:192.0.2.1'));
    assert.ok(!isValidIp('2001:db8::1::2'));
    assert.ok(!isValidIp('2001:db8:g::1'));
    assert.ok(!isValidIp('2001:db8:12345::1'));
    assert.ok(!isValidIp('abc'));
    assert.ok(!isValidIp(''));
  });
});

describe('parseExemptArgs', () => {
  it('add·remove를 여러 번 받는다', () => {
    const args = ['x.zip', '--exempt-ip', 'add:192.0.2.1', '--plan', '--exempt-ip', 'remove:2001:db8::1'];
    assert.deepEqual(parseExemptArgs(args), [
      { op: 'add', ip: '192.0.2.1' },
      { op: 'remove', ip: '2001:db8::1' },
    ]);
  });
  it('없으면 빈 배열', () => {
    assert.deepEqual(parseExemptArgs(['x.zip', '--param', 'MemorySize=512']), []);
  });
  it('잘못된 값은 오류, 메시지에 IP를 넣지 않는다', () => {
    assert.throws(() => parseExemptArgs(['--exempt-ip']), /add:<IP>/);
    assert.throws(() => parseExemptArgs(['--exempt-ip', '--plan']), /add:<IP>/);
    assert.throws(() => parseExemptArgs(['--exempt-ip', '192.0.2.1']), /add:<IP> 또는 remove:<IP>만/);
    assert.throws(() => parseExemptArgs(['--exempt-ip', 'put:192.0.2.1']), /add:<IP> 또는 remove:<IP>만/);
    assert.throws(() => parseExemptArgs(['--exempt-ip', 'add:192.0.2.1,198.51.100.2']), /쉼표나 공백/);
    assert.throws(() => parseExemptArgs(['--exempt-ip', 'add:192.0.2.1 ']), /쉼표나 공백/);
    try {
      parseExemptArgs(['--exempt-ip', 'add:192.0.2.300']);
      assert.fail('오류가 나야 한다');
    } catch (e) {
      assert.match(e.message, /형식이 아닙니다/);
      assert.ok(!e.message.includes('192.0.2'));
    }
  });
});

describe('parseCurrentList', () => {
  it('None·빈 값은 빈 목록', () => {
    assert.deepEqual(parseCurrentList('None\n'), []);
    assert.deepEqual(parseCurrentList(''), []);
    assert.deepEqual(parseCurrentList(undefined), []);
    assert.deepEqual(parseCurrentList('  \r\n'), []);
  });
  it('쉼표 구분, 공백·중복·빈 칸 정리', () => {
    assert.deepEqual(parseCurrentList('192.0.2.1, 198.51.100.2,,192.0.2.1\n'), ['192.0.2.1', '198.51.100.2']);
  });
});

describe('applyExemptOps', () => {
  it('추가·삭제를 차례로 적용하고 중복은 넣지 않는다', () => {
    const r = applyExemptOps(
      ['192.0.2.1', '198.51.100.2'],
      [
        { op: 'add', ip: '2001:db8::1' },
        { op: 'add', ip: '192.0.2.1' },
        { op: 'remove', ip: '198.51.100.2' },
        { op: 'remove', ip: '198.51.100.9' },
      ],
    );
    assert.deepEqual(r, { list: ['192.0.2.1', '2001:db8::1'], added: 1, removed: 1, skipped: 2 });
  });
  it('빈 목록에서 시작', () => {
    const r = applyExemptOps([], [{ op: 'add', ip: '192.0.2.1' }]);
    assert.deepEqual(r.list, ['192.0.2.1']);
    assert.equal(r.list.join(','), '192.0.2.1');
  });
  it('같은 IP를 더했다 빼면 원래대로', () => {
    const r = applyExemptOps(
      ['192.0.2.1'],
      [
        { op: 'add', ip: '198.51.100.2' },
        { op: 'remove', ip: '198.51.100.2' },
      ],
    );
    assert.deepEqual(r.list, ['192.0.2.1']);
  });
});

describe('summarize', () => {
  it('개수만 쓰고 IP는 쓰지 않는다', () => {
    const s = summarize({ list: ['192.0.2.1', '2001:db8::1'], added: 1, removed: 0, skipped: 0 });
    assert.equal(s, '차단 예외 IP: 2개(추가 1, 삭제 0)');
    assert.equal(
      summarize({ list: [], added: 0, removed: 0, skipped: 1 }),
      '차단 예외 IP: 0개(추가 0, 삭제 0, 변화 없음 1)',
    );
  });
});
