// CloudFront Function (cloudfront-js-2.0, viewer request) — /tiles/{z}/{y}/{x}.png
// 브이월드 배경지도(WMTS Base)를 CloudFront가 직접 받아 오게 주소를 바꾼다. 키는 CloudFront 원본 경로에 있다
// (/req/wmts/1.0.0/{key}/Base). 이 함수는 키를 모른다.
// - 레벨 6~19만(Base 레벨, 명세). 브이월드는 범위 밖 요청에도 200 + XML 오류를 주므로 여기서 막는다.
// - 한국 범위 밖 타일은 원본으로 보내지 않는다 → 우리 키로 다른 지역 타일을 긁어 가지 못하게.
//   응답은 204(본문 없음, 하루 캐시, 이슈 #24): maplibre는 빈 응답을 투명 타일로 그린다(오류 아님). 403이면 지도를
//   한국 밖으로 끈 정상 사용자가 차단 갱신의 앞단 거절로 세진다(차단 갱신은 함수의 200·204 응답을 세지 않는다).
// - 범위 값은 지도(app/ui/tile-range.ts)와 같아야 한다. test/tiles-function.test.ts가 잰다.
// - BLOCKED(이슈 #23): 문지기(guard.js)와 같은 자동 차단 목록(IP → 차단 끝 시각, epoch 초). 한 behavior의
//   viewer request에는 함수를 하나만 걸 수 있어 문지기를 타일 경로에 같이 걸 수 없다 → 같은 목록을 여기에도 둔다.
//   차단 갱신 Lambda(pnu-web-guard)가 문지기와 같은 내용으로 이 줄만 바꿔 다시 게시한다.
//   이 줄의 모양(한 줄, var BLOCKED = {...};)을 바꾸지 말 것.
// 모듈 문법(import/export)을 쓸 수 없는 런타임이다. 테스트는 이 파일을 그대로 읽어 handler를 꺼낸다.

var BLOCKED = {};

var MIN_Z = 6;
var MAX_Z = 19;
// 대략적인 한국 범위(제주·마라도·독도 포함, 여유 있게)
var LON_MIN = 124;
var LON_MAX = 132;
var LAT_MIN = 32.9;
var LAT_MAX = 39;

function lonToX(lon, n) {
  return Math.floor(((lon + 180) / 360) * n);
}

function latToY(lat, n) {
  var r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
}

function reject(status, text) {
  return {
    statusCode: status,
    statusDescription: text,
    headers: { 'cache-control': { value: 'public, max-age=86400' } },
  };
}

function empty() {
  return {
    statusCode: 204,
    statusDescription: 'No Content',
    headers: { 'cache-control': { value: 'public, max-age=86400' } },
  };
}

function handler(event) {
  var request = event.request;
  // 차단 응답은 캐시하지 않는다(풀린 뒤 브라우저가 403을 들고 있지 않게)
  var until = BLOCKED[event.viewer.ip];
  if (until && until > Date.now() / 1000) {
    return { statusCode: 403, statusDescription: 'Forbidden', headers: { 'cache-control': { value: 'no-store' } } };
  }
  var m = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/.exec(request.uri);
  if (!m) return reject(404, 'Not Found');
  var z = Number(m[1]);
  var y = Number(m[2]);
  var x = Number(m[3]);
  if (z < MIN_Z || z > MAX_Z) return reject(404, 'Not Found');
  var n = Math.pow(2, z);
  if (x >= n || y >= n) return reject(404, 'Not Found');
  // 위도가 클수록 y가 작다
  if (x < lonToX(LON_MIN, n) || x > lonToX(LON_MAX, n) || y < latToY(LAT_MAX, n) || y > latToY(LAT_MIN, n)) {
    return empty();
  }
  // 원본 경로(/req/wmts/1.0.0/{key}/Base) 뒤에 붙을 부분만 남긴다. 쿼리는 버린다.
  request.uri = '/' + z + '/' + y + '/' + x + '.png';
  request.querystring = {};
  return request;
}
