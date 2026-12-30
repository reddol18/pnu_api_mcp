/**
 * 배경지도 타일 범위 — 타일 CloudFront Function(`cloudfront/tiles.js`)이 통과시키는 범위와 같은 값(이슈 #24).
 * CloudFront Function은 import할 수 없어 같은 값을 그 파일에도 따로 적는다. 둘이 같은지는 test/tiles-function.test.ts가 잰다.
 * 지도가 이 범위 밖 타일을 요청하지 않게 해서, 정상 사용자가 앞단 거절로 세지지 않게 한다.
 */
export const TILE_MIN_ZOOM = 6;
export const TILE_MAX_ZOOM = 19;
/** [서, 남, 동, 북] — 대략적인 한국 범위(제주·마라도·독도 포함, 여유 있게) */
export const TILE_BOUNDS: [number, number, number, number] = [124, 32.9, 132, 39];
