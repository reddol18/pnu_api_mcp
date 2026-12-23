// 차단 갱신 Lambda pnu-web-guard (이슈 #8·#17). EventBridge가 10분마다 부른다.
// 최근 WINDOW_MINUTES분 동안
//  (1) 요청 로그(/aws/lambda/pnu-web, {"log":"access",...})에서 요청 수·4xx/5xx 수가 기준을 넘은 IP
//  (2) CloudFront 접근 로그(us-east-1)에서 앞단 거절(문지기 404·405·403, 허용 안 된 메서드) 수가 기준을 넘은 IP
// 를 찾아 문지기 CloudFront Function(guard.js)의 BLOCKED 줄에 넣고 다시 게시한다.
// 차단은 BLOCK_HOURS 뒤 저절로 풀린다(함수가 시각을 보고, 다음 갱신 때 목록에서도 뺀다).
// DRY_RUN=true면 무엇을 막을지 로그만 남긴다. EDGE_DRY_RUN=true면 (2)만 기록하고 막지 않는다.
// EXEMPT_IPS(쉼표 구분, 개발자 IP)는 어느 쪽 기준을 넘어도 막지 않는다.
// 기준값·예외 IP는 스택 파라미터로만 준다(공개 저장소에 적지 않는다). deploy.mjs가 주석 줄을 빼고 템플릿에 끼워 넣는다.

const BLOCKED_LINE = /^var BLOCKED = (\{.*\});$/m;
// CloudFront Function 코드 크기 상한(바이트)
const CODE_LIMIT = 10240;

function parseBlocked(code) {
  const m = BLOCKED_LINE.exec(code);
  if (!m) throw new Error('guard 함수에 BLOCKED 줄이 없다');
  return JSON.parse(m[1]);
}

function sortedJson(map) {
  return JSON.stringify(Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1))));
}

function writeBlocked(code, map) {
  return code.replace(BLOCKED_LINE, () => `var BLOCKED = ${sortedJson(map)};`);
}

// 기한 지난 것 빼고, 새로 걸린 IP는 now+blockSec까지(이미 있으면 늘린다). 많으면 늦게 풀리는 것부터 max개
function nextBlocked(current, offenders, now, blockSec, max) {
  const next = {};
  for (const [ip, until] of Object.entries(current)) if (until > now) next[ip] = until;
  for (const ip of offenders) next[ip] = Math.max(next[ip] ?? 0, now + blockSec);
  return Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => b[1] - a[1])
      .slice(0, max),
  );
}

function num(v) {
  if (!Number.isInteger(Number(v)) || Number(v) < 1) throw new Error(`기준값은 1 이상 정수여야 한다: ${v}`);
  return Number(v);
}

// 소스맵(*.map) 404는 오류로 세지 않는다(#20): 배포물에 .map이 없는데 maplibre 파일의 sourceMappingURL 주석 때문에
// 개발자 도구를 연 브라우저가 요청한다. 요청 수(n)에는 남겨 소스맵을 긁는 스캐너는 요청 수 기준으로 계속 걸린다
function offenderQuery(maxRequests, maxErrors) {
  return [
    'filter log = "access" and ispresent(ip) and ip != "127.0.0.1"',
    'stats count(*) as n, sum(s >= 400 and not (s = 404 and p like /\\.map$/)) as err by ip',
    `filter n >= ${num(maxRequests)} or err >= ${num(maxErrors)}`,
    'limit 200',
  ].join(' | ');
}

// 브라우저 자동 아이콘 요청(#19): 문지기가 204로 바로 응답한다. 세지 않는다
const BROWSER_ICON_PATHS = ['/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'];

// 필드 값이 모두 문자열이다. 문지기가 바로 돌려주는 정상 응답(robots.txt 200, 아이콘 204)과
// 아이콘 경로는 세지 않는다. 문지기 404·403·허용 안 된 메서드 거절만 센다
function edgeQuery(maxRejects) {
  const icons = BROWSER_ICON_PATHS.map((p) => `"${p}"`).join(', ');
  return [
    `filter (\`x-edge-result-type\` = "FunctionGeneratedResponse" and \`sc-status\` not in ["200", "204"] and \`cs-uri-stem\` not in [${icons}]) or \`x-edge-detailed-result-type\` = "InvalidRequestMethod"`,
    'stats count(*) as rej by `c-ip`',
    `filter rej >= ${num(maxRejects)}`,
    'limit 200',
  ].join(' | ');
}

function exemptSet(v) {
  return new Set(
    String(v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

// 막을 IP: 요청 로그 기준 + (기록만이 아니면) 앞단 거절 기준, 예외 IP는 뺀다
function pickOffenders(rows, edgeRows, edgeDryRun, exempt) {
  const edge = edgeDryRun ? [] : edgeRows.map((r) => r['c-ip']);
  return [...new Set([...rows.map((r) => r.ip), ...edge])].filter((ip) => ip && !exempt.has(ip));
}

async function runQuery(logs, region, group, queryString, now, minutes) {
  const lc = new logs.CloudWatchLogsClient(region ? { region } : {});
  const { queryId } = await lc.send(
    new logs.StartQueryCommand({ logGroupName: group, startTime: now - minutes * 60, endTime: now, queryString }),
  );
  let res;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    res = await lc.send(new logs.GetQueryResultsCommand({ queryId }));
    if (!['Scheduled', 'Running'].includes(res.status)) break;
  }
  if (res?.status !== 'Complete') throw new Error(`Logs Insights 질의 실패(${group}): ${res?.status}`);
  return res.results.map((r) => Object.fromEntries(r.map((f) => [f.field, f.value])));
}

async function handler() {
  const logs = require('@aws-sdk/client-cloudwatch-logs');
  const cf = require('@aws-sdk/client-cloudfront');
  const env = process.env;
  const now = Math.floor(Date.now() / 1000);
  const win = Number(env.WINDOW_MINUTES);
  const exempt = exemptSet(env.EXEMPT_IPS);
  const rows = await runQuery(logs, null, env.LOG_GROUP, offenderQuery(env.MAX_REQUESTS, env.MAX_ERRORS), now, win);
  const edgeRows = await runQuery(logs, 'us-east-1', env.EDGE_LOG_GROUP, edgeQuery(env.MAX_EDGE_REJECTS), now, win);
  const offenders = pickOffenders(rows, edgeRows, env.EDGE_DRY_RUN === 'true', exempt);

  const c = new cf.CloudFrontClient({ region: 'us-east-1' });
  const name = env.GUARD_FUNCTION;
  const desc = await c.send(new cf.DescribeFunctionCommand({ Name: name, Stage: 'DEVELOPMENT' }));
  const got = await c.send(new cf.GetFunctionCommand({ Name: name, Stage: 'DEVELOPMENT' }));
  const code = Buffer.from(got.FunctionCode).toString('utf8');
  const current = parseBlocked(code);
  let max = Number(env.MAX_ENTRIES);
  let next = nextBlocked(current, offenders, now, Number(env.BLOCK_HOURS) * 3600, max);
  while (Buffer.byteLength(writeBlocked(code, next)) > CODE_LIMIT && max > 0) {
    max = Math.floor(max * 0.8);
    next = nextBlocked(current, offenders, now, Number(env.BLOCK_HOURS) * 3600, max);
  }
  const added = Object.keys(next).filter((ip) => !(ip in current));
  const removed = Object.keys(current).filter((ip) => !(ip in next));
  const summary = {
    guard: 'checked',
    offenders: rows,
    edge: edgeRows,
    blocked: Object.keys(next).length,
    added,
    removed,
  };
  if (sortedJson(next) === sortedJson(current)) return console.log(JSON.stringify(summary));
  if (env.DRY_RUN === 'true') return console.log(JSON.stringify({ ...summary, guard: 'dry-run' }));

  const up = await c.send(
    new cf.UpdateFunctionCommand({
      Name: name,
      IfMatch: desc.ETag,
      FunctionConfig: desc.FunctionSummary.FunctionConfig,
      FunctionCode: Buffer.from(writeBlocked(code, next)),
    }),
  );
  await c.send(new cf.PublishFunctionCommand({ Name: name, IfMatch: up.ETag }));
  console.log(JSON.stringify({ ...summary, guard: 'published' }));
}

module.exports = {
  handler,
  parseBlocked,
  writeBlocked,
  nextBlocked,
  offenderQuery,
  edgeQuery,
  exemptSet,
  pickOffenders,
};
