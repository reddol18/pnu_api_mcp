import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { TILE_BOUNDS, TILE_MAX_ZOOM, TILE_MIN_ZOOM } from '../app/ui/tile-range';

// CloudFront Function 파일을 배포되는 그대로 읽어 handler를 꺼낸다(모듈 문법이 없는 런타임이라)
const code = readFileSync(new URL('../cloudfront/tiles.js', import.meta.url), 'utf8');
type Req = { uri: string; querystring: Record<string, unknown> };
type Res = { statusCode: number; headers: Record<string, { value: string }> };
type Handler = (e: { request: Req; viewer: { ip: string } }) => Req | Res;
const load = (src: string) => new Function(`${src}; return handler;`)() as Handler;
const handler = load(code);

const updater = createRequire(import.meta.url)('../cloudfront/guard-updater.cjs') as {
  parseBlocked(code: string): Record<string, number>;
  writeBlocked(code: string, map: Record<string, number>): string;
};

const run = (uri: string, ip = '198.51.100.1', h = handler) =>
  h({ request: { uri, querystring: { a: { value: '1' } } }, viewer: { ip } });

describe('타일 CloudFront Function', () => {
  it('한국 타일은 원본 경로 뒤에 붙을 주소로 바꾼다 (명세 예시: 11/793/1746)', () => {
    expect(run('/tiles/11/793/1746.png')).toEqual({ uri: '/11/793/1746.png', querystring: {} });
  });

  it('높은 레벨 서울 타일 (19/203127/446928)', () => {
    expect(run('/tiles/19/203127/446928.png')).toMatchObject({ uri: '/19/203127/446928.png' });
  });

  it.each([
    ['레벨 5', '/tiles/5/12/27.png'],
    ['레벨 20', '/tiles/20/1/1.png'],
    ['형식 오류', '/tiles/11/793/abc.png'],
    ['확장자 없음', '/tiles/11/793/1746'],
    ['경로 탈출', '/tiles/../11/793/1746.png'],
    ['범위 밖 좌표', '/tiles/6/64/9999.png'],
  ])('404: %s', (_, uri) => {
    expect(run(uri)).toMatchObject({ statusCode: 404 });
  });

  // 타일 번호는 웹 메르카토르 공식으로 계산한 값 (z=11)
  // 원본으로 보내지 않고 204(본문 없음, 하루 캐시) — 403이면 정상 사용자가 앞단 거절로 세진다(#24)
  it.each([
    ['도쿄', '/tiles/11/806/1818.png'],
    ['베이징', '/tiles/11/776/1686.png'],
    ['뉴욕', '/tiles/11/770/603.png'],
  ])('한국 밖은 204: %s', (_, uri) => {
    expect(run(uri)).toEqual({
      statusCode: 204,
      statusDescription: 'No Content',
      headers: { 'cache-control': { value: 'public, max-age=86400' } },
    });
  });

  it.each([
    ['제주', '/tiles/11/821/1743.png'],
    ['마라도', '/tiles/11/824/1742.png'],
    ['독도 (경도 132 경계 칸)', '/tiles/11/795/1774.png'],
  ])('한국 가장자리도 허용: %s', (_, uri) => {
    expect(run(uri)).toMatchObject({ uri: uri.replace('/tiles', '') });
  });

  it('CloudFront Function 코드 크기 상한(10KB) 안', () => {
    expect(Buffer.byteLength(code)).toBeLessThan(10240);
  });
});

describe('타일 경로 자동 차단 (#23)', () => {
  it('원본의 BLOCKED 줄은 빈 목록이고 차단 갱신 Lambda가 읽고 쓸 수 있다', () => {
    expect(updater.parseBlocked(code)).toEqual({});
    const written = updater.writeBlocked(code, { '203.0.113.9': 1 });
    expect(updater.parseBlocked(written)).toEqual({ '203.0.113.9': 1 });
    // 다른 줄은 그대로
    expect(written.replace(/^var BLOCKED = .*$/m, '')).toBe(code.replace(/^var BLOCKED = .*$/m, ''));
  });

  it('차단된 IP는 기한 전까지 정상 타일도 403(캐시 안 함), 기한 지난 IP와 다른 IP는 그대로 통과', () => {
    const now = Math.floor(Date.now() / 1000);
    const h = load(updater.writeBlocked(code, { '203.0.113.9': now + 3600, '203.0.113.10': now - 1 }));
    expect(run('/tiles/11/793/1746.png', '203.0.113.9', h)).toEqual({
      statusCode: 403,
      statusDescription: 'Forbidden',
      headers: { 'cache-control': { value: 'no-store' } },
    });
    // 경로 검사보다 먼저 막는다
    expect(run('/tiles/5/12/27.png', '203.0.113.9', h)).toMatchObject({ statusCode: 403 });
    expect(run('/tiles/11/793/1746.png', '203.0.113.10', h)).toEqual({ uri: '/11/793/1746.png', querystring: {} });
    expect(run('/tiles/11/793/1746.png', '198.51.100.1', h)).toEqual({ uri: '/11/793/1746.png', querystring: {} });
    // 차단된 IP는 범위 밖 타일도 403(204가 아니다 — 차단 응답은 앞단 거절로 센다)
    expect(run('/tiles/11/806/1818.png', '203.0.113.9', h)).toMatchObject({
      statusCode: 403,
      headers: { 'cache-control': { value: 'no-store' } },
    });
    // 차단과 관계없는 범위 밖 타일은 204 하루 캐시
    expect(run('/tiles/11/806/1818.png', '198.51.100.1', h)).toMatchObject({
      statusCode: 204,
      headers: { 'cache-control': { value: 'public, max-age=86400' } },
    });
  });
});

// 지도(MapView)의 이동·확대 범위와 원본 bounds는 tile-range.ts에서 온다. CloudFront Function은 import할 수 없어
// 같은 값을 따로 적으니, 둘이 어긋나지 않는지 잰다(#24)
describe('지도와 타일 함수의 범위가 같다 (#24)', () => {
  const fnRange = new Function(`${code}; return { MIN_Z, MAX_Z, LON_MIN, LON_MAX, LAT_MIN, LAT_MAX };`)() as Record<
    string,
    number
  >;

  it('레벨·경위도 범위가 같은 값', () => {
    expect(fnRange).toEqual({
      MIN_Z: TILE_MIN_ZOOM,
      MAX_Z: TILE_MAX_ZOOM,
      LON_MIN: TILE_BOUNDS[0],
      LAT_MIN: TILE_BOUNDS[1],
      LON_MAX: TILE_BOUNDS[2],
      LAT_MAX: TILE_BOUNDS[3],
    });
  });

  // maplibre의 원본 bounds(TileBounds.contains)는 x가 [floor(서), ceil(동)) 안인 타일만 요청한다.
  // 그 타일이 모두 함수를 통과하는지(204·404가 아닌지) 레벨마다 가장자리 네 귀퉁이로 잰다
  const lonToX = (lon: number, n: number) => ((lon + 180) / 360) * n;
  const latToY = (lat: number, n: number) => {
    const r = (lat * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  };
  it.each(Array.from({ length: TILE_MAX_ZOOM - TILE_MIN_ZOOM + 1 }, (_, i) => TILE_MIN_ZOOM + i))(
    '레벨 %i: 지도가 요청할 수 있는 가장자리 타일은 모두 통과',
    (z) => {
      const n = 2 ** z;
      const [w, s, e, north] = TILE_BOUNDS;
      const xs = [Math.floor(lonToX(w, n)), Math.ceil(lonToX(e, n)) - 1];
      const ys = [Math.floor(latToY(north, n)), Math.ceil(latToY(s, n)) - 1];
      for (const x of xs)
        for (const y of ys) {
          const uri = `/tiles/${z}/${y}/${x}.png`;
          expect(run(uri), uri).toEqual({ uri: `/${z}/${y}/${x}.png`, querystring: {} });
        }
    },
  );
});
