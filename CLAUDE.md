# pnu_api_mcp

주소·PNU로 건물과 필지의 관계를 판정하는 MCP 서버와 웹. 설계는 `docs/design.md`.

## 세션을 시작하면

1. `docs/design.md` §7 작업 순서에서 `← 다음 작업` 표시를 찾는다. 끝낸 항목은 `[x]`로 바꾸고 다음 항목으로 표시를 옮긴다.
2. §3의 **「아직 확인 안 된 것」** 목록을 본다. 구현하면서 실제 응답으로 확인한 것은 「확인된 사실」로 옮긴다. 기억으로 채우지 않는다.
3. `.env`에 어떤 키가 있는지 **값을 출력하지 말고** 이름만 확인한다(`DATA_GO_KR_KEY`가 비어 있으면 사용자에게 묻는다).

## 개발 환경 메모 (Windows)

- pnpm은 corepack으로 사용자 npm 폴더(`npm prefix -g`)에 설치돼 있다. `pnpm`을 못 찾으면 PowerShell에서 `$env:Path="$(npm prefix -g);$env:Path"`.
- pnpm의 `minimumReleaseAge` 정책이 공개 하루 미만 패키지를 막는다. 막히면 **예외를 추가하지 말고** 한 단계 이전 버전으로 고정한다.
- 검증 한 번에: `pnpm lint; pnpm turbo run typecheck test build`. 포맷 자동 수정은 `pnpm exec biome check --write .` (`.github/ISSUE_TEMPLATE`은 포맷 대상에서 뺐다 — 머리말이 깨진다).
- 공공 API 실제 응답을 fixture로 저장할 때 요청 URL·응답에 들어간 키(`confmKey`, `serviceKey`, `key`)는 반드시 지운다. 공개 레포다.

## 구조

```
packages/core   PNU·법정동·대장 키·주소 검색(juso)·대장 조회(건축HUB)·공간 조회(VWorld + Turf), 관계 분류 — 로직은 전부 여기
packages/mcp    MCP 서버 (stdio). core만 호출. 도구 5개, 응답 모양은 core의 present.ts. 루트 .mcp.json이 .env를 읽어 띄운다
apps/web        Next.js 16. core만 호출(/api/analyze). 로컬 실행: pnpm --filter @pnu/web dev (루트 .env를 읽는다)
infra           AWS 배포: template.yaml(CloudFormation), deploy.mjs, run.sh. zip은 GitHub Actions build-lambda가 만든다
```

## 배포 (AWS, IAM Identity Center 프로필 pnu-admin)

- AWS CLI는 `F:\aws_cli\aws.exe`(PATH에 없음), 리전 `ap-northeast-2`. 인증은 IAM Identity Center(서울 리전 조직 인스턴스, 권한 세트 AdministratorAccess)의 CLI 프로필 `pnu-admin`(sso-session `pnu`). 로그인은 `F:\aws_cli\aws.exe sso login --profile pnu-admin`(브라우저+MFA, 세션 7일). 만료되면 `ExpiredToken`·SSO 토큰 만료 오류가 나니 다시 로그인한다. 모든 aws 명령과 `deploy.mjs` 전에 `$env:AWS_PROFILE='pnu-admin'`을 둔다(아래 명령 예시는 이 설정을 전제로 한다). 루트 계정은 평소에 쓰지 않는다.
- 순서: main에 push → `build-lambda` 성공 → `gh run download <id> -n pnu-web-lambda -D <폴더>` → `$env:AWS_PROFILE='pnu-admin'; $env:AWS_CLI='F:\aws_cli\aws.exe'; $env:BUDGET_EMAIL='…'; node infra/deploy.mjs <zip>`. 차단 예외 IP만 바꿀 때도 같은 명령에 `--exempt-ip add:<IP>`/`remove:<IP>`를 붙인다(아래 「의심 접속 차단」).
- AWS 리소스를 만들거나 바꾸는 명령은 실행 전에 무엇을 만드는지·비용을 사용자에게 보여 주고 확인받는다.
- 파라미터 바꾸기: `--param MemorySize=512`, `--param ReservedConcurrency=100`, `--param KillSwitchGbSeconds=10000`. 주지 않으면 스택의 기존 값을 쓴다.
- **차단 스위치가 내렸을 때(메일 "pnu-web-usage-kill-switch" ALARM):** 웹 함수의 예약 동시 실행이 0이라 모든 요청이 거절된다. 원인(로그·급증)을 먼저 보고, 되살리기는 `F:\aws_cli\aws.exe lambda put-function-concurrency --function-name pnu-web --reserved-concurrent-executions 100 --region ap-northeast-2` 또는 다시 배포(템플릿 값으로 돌아간다). 경보가 아직 ALARM이면 다음 5분 지표에서 다시 내려가지 않게 원인부터 막는다.

- **5xx 경보 메일(`pnu-web-5xx`, us-east-1, 이슈 #11):** CloudFront 접근 로그에서 5분 동안 5xx가 `Alert5xxThreshold`(기본 5)건 이상이면 메일, 정상으로 돌아오면 다시 메일. 받으면 아래 「CloudFront 접근 로그」의 5xx 원인 질의부터 본다. 차단 스위치가 내리면(안내 페이지 503) 이 경보도 함께 울린다. 허용 안 된 메서드(POST 등) 거절도 안내 페이지 503으로 나가지만 `InvalidRequestMethod`라 세지 않는다(#16, 스캐너 POST 9건으로 오탐이 났었다). 기준 바꾸기 `--param Alert5xxThreshold=N`. 지도 타일(`/tiles/*`) 5xx는 이 경보에서 빠진다.
  - **타일 5xx는 별도 경보 `pnu-web-tiles-5xx`(이슈 #22, "VWorld 타일 원본 오류"):** 5분 동안 `/tiles/*` 5xx가 `AlertTiles5xxThreshold`(기본 50)건 이상이면 같은 주제로 메일, 정상으로 돌아오면 다시 메일. 받으면 접속점부터 본다: ``filter `cs-uri-stem` like /^\/tiles\// and `sc-status` like /^5/ | parse `x-edge-location` /^(?<pop>[A-Z]+)/ | stats count(*) as n by pop, `x-edge-detailed-result-type` ``. ICN이 아닌 해외 접속점이면 브이월드의 국외 접속 제한 쪽이다(이슈 #21, 타일 원본에 Origin Shield 서울을 켰으니 다시 나면 Origin Shield가 서울 밖으로 돌았는지 본다). 기준 바꾸기 `--param AlertTiles5xxThreshold=N`.

- **외부 가동 확인(이슈 #12):** UptimeRobot(무료, 사용자 계정)이 5분마다 `HEAD /`를 확인하고 실패하면 메일. 계정 정보는 여기 적지 않는다. 문지기의 `UPTIME_MONITOR` 예외가 없으면 403으로 "Down"이 된다.

## 요청 통계 (CloudWatch Logs Insights, 로그 그룹 `/aws/lambda/pnu-web`, 7일 보관)

웹 Lambda가 요청마다 `{"log":"access","m","p","s","ms","ip","ua"}` 한 줄을 남긴다(`infra/access-log.cjs`, 쿼리 문자열은 남기지 않는다). CloudFront 캐시에서 끝난 요청(정적 파일·타일)은 Lambda에 오지 않아 여기 없다. 콜드 스타트마다 Lambda Web Adapter의 readiness check(내부 `GET /`, ua 없음)가 한 줄씩 `ip` 없이(`null`) 남는다(이슈 #18). 이 수정 배포 전 로그에는 `ip=127.0.0.1`로 남아 있으니 통계에서 `ip != "127.0.0.1"`로 뺀다(이제는 `isPresent(ip)`로 거른다).

- 경로·응답 코드별: `filter log="access" | stats count(*) as n, avg(ms) as avgMs by p, s | sort n desc | limit 30`
- IP별(스캐너 찾기): `filter log="access" | stats count(*) as n, sum(s>=400) as err by ip | sort n desc | limit 20`
- 시간대별: `filter log="access" | stats count(*) as n by bin(1h)`
- IP·UA는 개인정보로 다룬다. 저장소·이슈에 그대로 옮기지 않는다.

**CloudFront 접근 로그**(이슈 #15, 로그 그룹 `pnu-web-cloudfront-access`, **us-east-1**, 14일 보관): Lambda까지 오지 않은 요청도 남는다. 스택 `pnu-web-cf-logs`(`infra/cf-logs.yaml`), `deploy.mjs`가 함께 배포. 필드는 JSON(`c-ip`, `cs-method`, `cs-uri-stem`, `sc-status`, `cs(User-Agent)`(URL 인코딩), `x-edge-result-type` 등), 쿼리 문자열·Referer·쿠키는 남기지 않는다. 문지기가 끝낸 요청은 `x-edge-result-type`이 `FunctionGeneratedResponse`, POST 등은 `Error`/`InvalidRequestMethod`. 질의할 때 `--region us-east-1`, 필드 이름은 백틱으로 감싼다. 값이 모두 문자열이라 `sum(... >= 400)`은 안 되고 `like /^[45]/`로 센다(`filter`의 비교는 된다).

- 결과 유형·코드별: ``stats count(*) as n by `x-edge-result-type`, `sc-status` | sort n desc``
- 문지기가 거절한 요청: ``filter `x-edge-result-type` = "FunctionGeneratedResponse" and `sc-status` != "200" | stats count(*) as n by `cs-uri-stem`, `sc-status` | sort n desc | limit 30``
- IP별(거절 포함): ``stats count(*) as n, sum(`sc-status` like /^[45]/) as err by `c-ip` | sort n desc | limit 20``
- CloudFront 단계 5xx 원인: ``filter `sc-status` >= 500 | stats count(*) as n by `x-edge-detailed-result-type`, `cs-uri-stem` ``

## 의심 접속 차단 (이슈 #8·#17)

- **문지기 CloudFront Function `pnu-web-guard`**(`apps/web/cloudfront/guard.js`)가 기본 동작(페이지·API) 앞에서 `/`·`/api/analyze`와 GET·HEAD만 통과시키고 나머지는 Lambda 호출 없이 404·405로 끝낸다. **페이지·API 경로를 새로 만들면 `ALLOWED`에 넣는다.**
- 브라우저가 저절로 요청하는 아이콘(`/favicon.ico`, `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png`)은 문지기가 204(본문 없음, 하루 캐시)로 바로 응답하고, 차단 갱신은 이 경로와 문지기의 200·204 응답을 앞단 거절로 세지 않는다(이슈 #19 — favicon 404로 정상 사용자가 막혔었다).
- 소스맵(`*.map`) 404는 차단 갱신의 요청 로그 오류 수에서 뺀다(요청 수에는 남는다). 배포물에 `.map`은 없지만 `static/media`의 maplibre 사본에 `sourceMappingURL` 주석이 남아 개발자 도구가 요청한다(이슈 #20). 정적 경로 요청의 `ip`도 실제 방문자 주소다.
- **차단 갱신 Lambda `pnu-web-guard`**(`apps/web/cloudfront/guard-updater.cjs`, 10분마다)가 두 로그 — 웹 Lambda 요청 로그(`/aws/lambda/pnu-web`)와 CloudFront 접근 로그(`pnu-web-cloudfront-access`, us-east-1) — 에서 기준을 넘은 IP를 문지기 함수의 `BLOCKED` 줄에 넣어 다시 게시한다(403, `GuardBlockHours` 뒤 자동 해제). 결과는 `/aws/lambda/pnu-web-guard` 로그의 `{"guard":"checked|dry-run|published",...}`(`offenders`는 요청 로그, `edge`는 앞단 거절에서 걸린 IP, `functions`는 다시 게시할 함수).
- **타일 경로도 막는다(#23):** `/tiles/*` behavior에는 viewer request 함수가 하나만 걸려(타일 함수 `pnu-web-tiles`, `apps/web/cloudfront/tiles.js`) 문지기가 닿지 않는다 → 타일 함수에도 같은 모양의 `var BLOCKED = {...};` 줄을 두고, 차단 갱신이 같은 목록을 두 함수에 게시한다(차단 IP의 타일은 403 `no-store`). 기준 목록은 문지기의 `BLOCKED`이고, 함수마다 자기 목록이 다를 때만 다시 게시하므로 한쪽만 비어도 다음 갱신에서 맞춰진다. 10KB 상한은 두 함수 코드 모두로 잰다. IP별 타일 요청 수는 아직 차단 기준에 없다(#23 메모).
- **범위 밖 타일은 204(이슈 #24):** 타일 함수는 한국 범위 밖 타일에 204(본문 없음, 하루 캐시)로 답한다 — 403이면 지도를 한국 밖으로 끈 정상 사용자가 앞단 거절로 세졌다(접근 로그에 응답 헤더가 없어 차단 IP의 403 `no-store`와 구분할 수 없다). 차단 갱신은 함수의 200·204를 세지 않는다. 지도(`apps/web/app/ui/MapView.tsx`)도 `maxBounds`·`minZoom`·`maxZoom`·원본 `bounds`로 범위 밖 타일을 요청하지 않는다. 범위 값은 `apps/web/app/ui/tile-range.ts`와 `tiles.js` 두 곳에 있고 `apps/web/test/tiles-function.test.ts`가 같은지 잰다 — **한쪽을 바꾸면 다른 쪽도 바꾼다.**
- 기준값(`GuardMaxRequests`·`GuardMaxErrors`)은 저장소에 적지 않고 배포 때 `--param`으로만 준다(스택에 남는다). 1주일 dry-run(오탐 0) 뒤 2026-12-02부터 `GuardDryRun=false`(실제 차단). 기록만 하려면 `--param GuardDryRun=true`.
- **앞단 거절(#17):** CloudFront 접근 로그에서 IP별로 문지기가 200이 아닌 응답으로 끝낸 요청 + 허용 안 된 메서드 거절(`InvalidRequestMethod`)을 센다(`/robots.txt`는 200이라 안 센다). `GuardMaxEdgeRejects`(기준)·`GuardEdgeDryRun`·`GuardExemptIps`(개발자 IP, 쉼표 구분, 어느 기준이든 막지 않음)는 `--param`으로만 주고 값은 저장소에 적지 않는다. 처음엔 `GuardEdgeDryRun=true`로 기록만 하고 결과 로그의 `"edge"` 필드로 오탐을 본 뒤 `false`로 바꾼다. 지금은 `GuardEdgeDryRun=false`로 실제 차단 중이다. 예외 IP는 `node infra/deploy.mjs <zip> --exempt-ip add:<IP>` / `--exempt-ip remove:<IP>`(여러 번 가능)로 하나씩 더하고 뺀다(차단 갱신 Lambda의 현재 목록에 합쳐 넘기고, 콘솔엔 개수만 찍는다). `--param GuardExemptIps=`는 목록 전체를 바꿀 때만 쓴다(둘을 함께 주면 멈춘다). 지금 목록은 `aws lambda get-function-configuration --function-name pnu-web-guard --query Environment.Variables.EXEMPT_IPS`로 본다.
- **잘못 막혔을 때:** `aws cloudfront get-function --name pnu-web-guard --stage DEVELOPMENT <파일>`로 받아 `var BLOCKED = {...};` 줄에서 그 IP를 빼고, `describe-function`의 ETag로 `update-function --if-match <ETag> --function-config Comment=…,Runtime=cloudfront-js-2.0 --function-code fileb://<파일>` → 새 ETag로 `publish-function`. 기준값이 너무 낮으면 다음 갱신에 다시 걸리니 `--param`으로 기준값부터 올린다. 타일 함수(`pnu-web-tiles`)는 문지기 목록을 따라가니 문지기만 고치면 다음 갱신에서 맞춰진다(바로 풀려면 같은 절차를 `pnu-web-tiles`에도).
- guard.js·tiles.js를 고쳐 배포하면 차단 목록이 비고 다음 갱신에서 다시 채워진다.
- **크롤러 정책(#10):** 주요 회사(Google·Microsoft·네이버·카카오·Apple·OpenAI·Anthropic)의 검색·AI 크롤러만 `/` 허용, 조회(`/api/`)는 어떤 크롤러도 안 된다. `/robots.txt`는 문지기가 바로 돌려준다(`CRAWLER_TOKENS`). 목록 밖 자칭 크롤러(`…bot/`, `+http://…` 꼴 User-Agent)는 403. 크롤러를 더 허용하려면 `CRAWLER_TOKENS`와 `MAJOR_CRAWLER`를 함께 고친다. 외부 가동 확인(UptimeRobot, #12)은 `UPTIME_MONITOR`로 `/`만 통과.

## 하네스

- 패키지 매니저 pnpm(workspace), 태스크 러너 Turborepo, 린트·포맷 Biome, 테스트 Vitest, TypeScript strict.
- 빌드·테스트는 루트에서 `pnpm turbo run <task>`로 한다. 패키지 디렉터리에서 따로 빌드하지 않는다(캐시 불일치).
- 무엇을 다시 빌드할지는 Turborepo 해시에 맡긴다. 골라서 빌드하지 않는다.
- 패키지 간 import는 workspace 패키지명(`@pnu/core`)으로. 상대경로로 다른 패키지를 넘지 않는다.
- 빌드에 영향을 주는 환경변수는 `turbo.json`의 `env`에 등록한다.
- 커밋 전: `pnpm lint` + `pnpm turbo run typecheck test build`.
- LLM 계층 없음(MCP 서버는 도구만 제공하고 추론은 클라이언트가 한다).

## 규칙

- **공개 레포다. API 키(`JUSO_KEY`, `DATA_GO_KR_KEY`, `VWORLD_KEY`)는 절대 커밋하지 않는다.** 로컬은 `.env`, CI·배포는 GitHub Secrets·AWS 비밀 저장소.
- 공공 API 엔드포인트·파라미터는 기억으로 쓰지 않는다. 포털 명세나 실제 응답으로 확인하고, 확인한 응답은 `packages/core/fixtures/`에 넣어 테스트로 묶는다.
- 필지구분 값 체계가 소스마다 다르다: PNU `1/2`, 건축물대장 `platGbCd` `0/1`. 변환은 `pnu.ts`의 함수만 쓴다.
- 확인하지 않은 값 체계는 해석하지 않고 원값을 돌려준다(예: 건물관리번호의 산 여부 자리).
- 테스트·예시에 개인 주소를 쓰지 않는다. 공공건물이나 블로그에 공개한 예시(상봉동 126-39)를 쓴다.
