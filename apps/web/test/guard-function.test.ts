import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// CloudFront Function 파일을 배포되는 그대로 읽어 handler를 꺼낸다(모듈 문법이 없는 런타임이라)
const source = readFileSync(new URL('../cloudfront/guard.js', import.meta.url), 'utf8');
type Req = { method: string; uri: string; headers: Record<string, { value: string }> };
type Res = { statusCode: number; body?: { data: string } };
const load = (code: string) =>
  new Function(`${code}; return handler;`)() as (e: { request: Req; viewer: { ip: string } }) => Req | Res;

const updater = createRequire(import.meta.url)('../cloudfront/guard-updater.cjs') as {
  parseBlocked(code: string): Record<string, number>;
  writeBlocked(code: string, map: Record<string, number>): string;
  nextBlocked(
    current: Record<string, number>,
    offenders: string[],
    now: number,
    blockSec: number,
    max: number,
  ): Record<string, number>;
  planUpdates(
    fns: { name: string; code: string }[],
    offenders: string[],
    now: number,
    blockSec: number,
    maxEntries: number,
  ): { current: Record<string, number>; next: Record<string, number>; updates: { name: string; code: string }[] };
  offenderQuery(maxRequests: number, maxErrors: number): string;
  edgeQuery(maxRejects: number): string;
  exemptSet(v: string | undefined): Set<string>;
  pickOffenders(
    rows: { ip?: string }[],
    edgeRows: { 'c-ip'?: string }[],
    edgeDryRun: boolean,
    exempt: Set<string>,
  ): string[];
};

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';
const run = (method: string, uri: string, ip = '198.51.100.1', code = source, ua = CHROME) =>
  load(code)({ request: { method, uri, headers: { 'user-agent': { value: ua } } }, viewer: { ip } });
const passed = (r: Req | Res) => 'uri' in r;

describe('문지기 CloudFront Function', () => {
  it.each([
    ['GET', '/'],
    ['HEAD', '/'],
    ['GET', '/api/analyze'],
  ])('통과: %s %s', (m, uri) => {
    expect(run(m, uri)).toMatchObject({ method: m, uri });
  });

  it.each([
    '/.env',
    '/wp-login.php',
    '/.git/config',
    '/api/analyze/',
    '/admin',
    '/index.html',
    '/favicon.png',
    '/favicon.ico/',
    '/apple-touch-icon-120x120.png',
  ])('없는 경로는 404: %s', (uri) => {
    expect(run('GET', uri)).toMatchObject({ statusCode: 404 });
  });

  it.each([
    ['GET', '/favicon.ico'],
    ['HEAD', '/favicon.ico'],
    ['GET', '/apple-touch-icon.png'],
    ['GET', '/apple-touch-icon-precomposed.png'],
  ])('브라우저 자동 아이콘 요청은 Lambda로 넘기지 않고 204 + 하루 캐시 (#19): %s %s', (m, uri) => {
    const r = run(m, uri);
    expect(passed(r)).toBe(false);
    expect(r).toMatchObject({ statusCode: 204, headers: { 'cache-control': { value: 'public, max-age=86400' } } });
    expect((r as Res).body).toBeUndefined();
  });

  it('아이콘 경로도 허용 안 된 메서드는 405, 차단된 IP는 403 (robots.txt와 같은 순서)', () => {
    expect(run('POST', '/favicon.ico')).toMatchObject({ statusCode: 405 });
    const now = Math.floor(Date.now() / 1000);
    const code = updater.writeBlocked(source, { '203.0.113.9': now + 3600 });
    expect(run('GET', '/favicon.ico', '203.0.113.9', code)).toMatchObject({ statusCode: 403 });
    expect(run('GET', '/robots.txt', '203.0.113.9', code)).toMatchObject({ statusCode: 403 });
  });

  it('CloudFront Function 코드 크기 상한(10KB) 안', () => {
    expect(Buffer.byteLength(source)).toBeLessThan(10240);
  });

  it.each(['POST', 'PUT', 'DELETE', 'OPTIONS'])('허용하지 않는 메서드는 405: %s', (m) => {
    expect(run(m, '/api/analyze')).toMatchObject({ statusCode: 405 });
  });

  it('차단 목록의 IP는 기한 전까지 403, 기한 뒤에는 통과', () => {
    const now = Math.floor(Date.now() / 1000);
    const code = updater.writeBlocked(source, { '203.0.113.9': now + 3600, '203.0.113.10': now - 1 });
    expect(run('GET', '/', '203.0.113.9', code)).toMatchObject({ statusCode: 403 });
    expect(passed(run('GET', '/', '203.0.113.10', code))).toBe(true);
    expect(passed(run('GET', '/', '198.51.100.1', code))).toBe(true);
  });
});

describe('크롤러 정책 (#10)', () => {
  const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const GPTBOT =
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.4; +https://openai.com/gptbot)';
  const YETI = 'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)';
  const get = (uri: string, ua: string) => run('GET', uri, '198.51.100.1', source, ua);

  it('robots.txt를 바로 돌려준다: 주요 크롤러는 / 허용·/api/ 거절, 나머지는 전부 거절', () => {
    const r = get('/robots.txt', CHROME) as Res;
    expect(r.statusCode).toBe(200);
    const txt = r.body?.data ?? '';
    for (const t of ['Googlebot', 'Google-Extended', 'Applebot-Extended', 'GPTBot', 'ClaudeBot', 'Yeti', 'bingbot']) {
      expect(txt).toContain(`User-agent: ${t}\n`);
    }
    expect(txt).toContain('Allow: /\nDisallow: /api/\n');
    expect(txt.endsWith('User-agent: *\nDisallow: /\n')).toBe(true);
  });

  it.each([GOOGLEBOT, GPTBOT, YETI])('주요 크롤러는 페이지 통과, 조회는 403: %s', (ua) => {
    expect(passed(get('/', ua))).toBe(true);
    expect(get('/api/analyze', ua)).toMatchObject({ statusCode: 403 });
  });

  it('외부 가동 확인(UptimeRobot)은 페이지만 통과, 조회는 403 (#12)', () => {
    const ua = 'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)';
    expect(passed(get('/', ua))).toBe(true);
    expect(get('/api/analyze', ua)).toMatchObject({ statusCode: 403 });
  });

  it.each([
    'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
    'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
    'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
    'Mozilla/5.0 (compatible; Some-crawler/1.0)',
  ])('목록 밖 자칭 크롤러는 페이지도 403: %s', (ua) => {
    expect(get('/', ua)).toMatchObject({ statusCode: 403 });
  });

  it.each([
    CHROME,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Linux; Android 11; CUBOT_X30 Build/RP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
    '',
  ])('일반 브라우저(휴대폰 제조사 CUBOT 포함)는 그대로: %s', (ua) => {
    expect(passed(get('/', ua))).toBe(true);
    expect(passed(get('/api/analyze', ua))).toBe(true);
  });
});

describe('차단 갱신 Lambda 로직', () => {
  it('원본의 BLOCKED 줄은 빈 목록이고, 바꿔 쓴 뒤 다시 읽힌다', () => {
    expect(updater.parseBlocked(source)).toEqual({});
    const code = updater.writeBlocked(source, { b: 2, a: 1 });
    expect(updater.parseBlocked(code)).toEqual({ a: 1, b: 2 });
    expect(code).toContain('var BLOCKED = {"a":1,"b":2};');
    // 다른 줄은 그대로
    expect(code.replace(/^var BLOCKED = .*$/m, '')).toBe(source.replace(/^var BLOCKED = .*$/m, ''));
  });

  it('기한 지난 IP는 빼고, 새로 걸린 IP는 넣고, 다시 걸리면 늘린다', () => {
    const next = updater.nextBlocked({ old: 100, keep: 5000, again: 2000 }, ['new', 'again'], 1000, 3600, 10);
    expect(next).toEqual({ keep: 5000, again: 4600, new: 4600 });
  });

  it('상한을 넘으면 늦게 풀리는 것부터 남긴다', () => {
    const next = updater.nextBlocked({ a: 2000, b: 3000, c: 4000 }, [], 1000, 3600, 2);
    expect(Object.keys(next).sort()).toEqual(['b', 'c']);
  });

  describe('문지기·타일 두 함수에 같은 목록 게시 (#23)', () => {
    const tiles = readFileSync(new URL('../cloudfront/tiles.js', import.meta.url), 'utf8');
    const now = 1000;

    it('새로 걸린 IP는 두 함수 모두에 게시하고, 다른 줄은 그대로 둔다', () => {
      const plan = updater.planUpdates(
        [
          { name: 'pnu-web-guard', code: source },
          { name: 'pnu-web-tiles', code: tiles },
        ],
        ['203.0.113.9'],
        now,
        3600,
        120,
      );
      expect(plan.current).toEqual({});
      expect(plan.next).toEqual({ '203.0.113.9': 4600 });
      expect(plan.updates.map((u) => u.name)).toEqual(['pnu-web-guard', 'pnu-web-tiles']);
      for (const u of plan.updates) expect(updater.parseBlocked(u.code)).toEqual({ '203.0.113.9': 4600 });
      const tilesCode = plan.updates[1]?.code ?? '';
      expect(tilesCode.replace(/^var BLOCKED = .*$/m, '')).toBe(tiles.replace(/^var BLOCKED = .*$/m, ''));
    });

    it('기준은 문지기 목록: 타일 함수만 비었으면(다시 배포·게시 실패) 타일 함수만 다시 게시한다', () => {
      const guard = updater.writeBlocked(source, { '203.0.113.9': 5000 });
      const plan = updater.planUpdates(
        [
          { name: 'pnu-web-guard', code: guard },
          { name: 'pnu-web-tiles', code: tiles },
        ],
        [],
        now,
        3600,
        120,
      );
      expect(plan.updates.map((u) => u.name)).toEqual(['pnu-web-tiles']);
      expect(updater.parseBlocked(plan.updates[0]?.code ?? '')).toEqual({ '203.0.113.9': 5000 });
    });

    it('두 함수가 이미 같으면 아무것도 게시하지 않는다', () => {
      const map = { '203.0.113.9': 5000 };
      const plan = updater.planUpdates(
        [
          { name: 'pnu-web-guard', code: updater.writeBlocked(source, map) },
          { name: 'pnu-web-tiles', code: updater.writeBlocked(tiles, map) },
        ],
        [],
        now,
        3600,
        120,
      );
      expect(plan.updates).toEqual([]);
    });

    it('항목이 많아도 게시하는 모든 함수가 10KB 안에 든다', () => {
      const many = Array.from({ length: 400 }, (_, i) => `2001:db8:${i.toString(16)}::${(i * 7).toString(16)}`);
      const plan = updater.planUpdates(
        [
          { name: 'pnu-web-guard', code: source },
          { name: 'pnu-web-tiles', code: tiles },
        ],
        many,
        now,
        3600,
        400,
      );
      expect(Object.keys(plan.next).length).toBeGreaterThan(0);
      expect(Object.keys(plan.next).length).toBeLessThan(400);
      for (const u of plan.updates) expect(Buffer.byteLength(u.code)).toBeLessThanOrEqual(10240);
    });
  });

  it('질의: 시작 확인 요청(127.0.0.1)을 빼고 기준값을 숫자로만 넣는다', () => {
    const q = updater.offenderQuery(300, 50);
    expect(q).toContain('ip != "127.0.0.1"');
    expect(q).toContain('filter n >= 300 or err >= 50');
    expect(() => updater.offenderQuery('1; drop' as unknown as number, 2)).toThrow();
    expect(() => updater.offenderQuery(0, 2)).toThrow();
  });

  it('질의(#20): 소스맵(.map) 404는 오류 수에서 빼고 요청 수에는 남긴다', () => {
    const q = updater.offenderQuery(300, 50);
    expect(q).toContain('count(*) as n,');
    expect(q).toContain('sum(s >= 400 and not (s = 404 and p like /\\.map$/)) as err by ip');
    // 앞의 filter에서 .map 경로를 통째로 빼지 않는다(요청 수 기준은 그대로)
    expect(q.split(' | ')[0]).not.toContain('.map');
  });

  it('앞단 거절 질의(#17): 문지기 거절·허용 안 된 메서드만 세고 robots.txt(200)는 빼며, 기준값은 숫자로만', () => {
    const q = updater.edgeQuery(8);
    expect(q).toContain('`x-edge-result-type` = "FunctionGeneratedResponse" and `sc-status` not in ["200", "204"]');
    expect(q).toContain('`x-edge-detailed-result-type` = "InvalidRequestMethod"');
    expect(q).toContain('filter rej >= 8');
    expect(() => updater.edgeQuery('1 or 1' as unknown as number)).toThrow();
  });

  it('앞단 거절 질의(#19): 브라우저 자동 아이콘 경로는 세지 않는다', () => {
    const q = updater.edgeQuery(8);
    expect(q).toContain(
      '`cs-uri-stem` not in ["/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"]',
    );
    // 아이콘 제외는 문지기 응답 쪽에만 걸린다(허용 안 된 메서드 거절은 경로와 관계없이 센다)
    expect(q).toMatch(/not in \[[^\]]*apple-touch-icon-precomposed\.png"\]\) or `x-edge-detailed-result-type`/);
  });

  it('앞단 거절 질의(#24): 타일 함수의 범위 밖 204는 세지 않고, 차단 IP의 타일 403은 경로와 관계없이 센다', () => {
    const q = updater.edgeQuery(8);
    const first = q.split(' | ')[0];
    // 204 제외는 함수가 만든 응답 전체에 걸린다(타일 함수 포함)
    expect(first).toContain('`sc-status` not in ["200", "204"]');
    // /tiles/ 경로를 통째로 빼지 않는다(403 no-store는 로그 필드로 범위 밖 403과 구분할 수 없어 204로 나눴다)
    expect(first).not.toContain('/tiles');
  });

  it('막을 IP: 두 기준을 합치고, 앞단 기준은 기록만일 때 빼며, 예외 IP는 언제나 뺀다 (#17)', () => {
    const rows = [{ ip: '203.0.113.1' }, { ip: '198.51.100.7' }];
    const edge = [{ 'c-ip': '203.0.113.1' }, { 'c-ip': '203.0.113.2' }, { 'c-ip': '198.51.100.7' }];
    const exempt = updater.exemptSet(' 198.51.100.7 , ');
    expect([...exempt]).toEqual(['198.51.100.7']);
    expect(updater.exemptSet(undefined).size).toBe(0);
    expect(updater.pickOffenders(rows, edge, false, exempt).sort()).toEqual(['203.0.113.1', '203.0.113.2']);
    expect(updater.pickOffenders(rows, edge, true, exempt)).toEqual(['203.0.113.1']);
  });
});
