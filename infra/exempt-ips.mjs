/**
 * 차단 예외 IP(GuardExemptIps, 이슈 #17)를 하나씩 더하고 빼는 순수 함수. deploy.mjs가 쓴다.
 * 파라미터가 NoEcho라 스택에서 읽을 수 없어, 차단 갱신 Lambda의 EXEMPT_IPS 현재 값에 add/remove를 적용한다.
 * IP 값은 공개 저장소·콘솔에 남기지 않는다(오류 메시지에도 넣지 않는다).
 * 테스트: node --test infra/exempt-ips.test.mjs
 */

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// 대충 맞으면 통과: 16진수·콜론(·IPv4 꼴 끝부분의 점)만, 콜론 2개 이상, "::"는 한 번까지
const IPV6 = /^[0-9a-fA-F:.]+$/;

/** IPv4(각 옥텟 0~255) 또는 IPv6 꼴인지 */
export function isValidIp(ip) {
  if (typeof ip !== 'string' || ip === '') return false;
  const m = ip.match(IPV4);
  if (m) return m.slice(1).every((o) => Number(o) <= 255 && (o === '0' || !o.startsWith('0')));
  if (!IPV6.test(ip) || !ip.includes(':')) return false;
  const colons = ip.split(':').length - 1;
  if (colons < 2 || colons > 7) return false;
  if (ip.split('::').length > 2) return false;
  return ip.split(':').every((g) => g.length <= 4 || IPV4.test(g));
}

/**
 * `--exempt-ip add:<IP>` / `--exempt-ip remove:<IP>`(여러 번)를 [{ op, ip }]로. 잘못되면 Error(IP는 메시지에 안 넣는다).
 */
export function parseExemptArgs(args) {
  const ops = [];
  args.forEach((a, i) => {
    if (a !== '--exempt-ip') return;
    const v = args[i + 1];
    if (!v || v.startsWith('--')) throw new Error('--exempt-ip 뒤에 add:<IP> 또는 remove:<IP>가 필요합니다');
    const sep = v.indexOf(':');
    const op = sep >= 0 ? v.slice(0, sep) : '';
    const ip = sep >= 0 ? v.slice(sep + 1) : '';
    if (op !== 'add' && op !== 'remove') {
      throw new Error(`--exempt-ip는 add:<IP> 또는 remove:<IP>만 받습니다 (${ops.length + 1}번째 값)`);
    }
    if (/[,\s]/.test(ip)) throw new Error(`--exempt-ip ${op}: 값에 쉼표나 공백을 넣을 수 없습니다 (IP 하나씩)`);
    if (!isValidIp(ip)) throw new Error(`--exempt-ip ${op}: IPv4·IPv6 형식이 아닙니다 (${ops.length + 1}번째 값)`);
    ops.push({ op, ip });
  });
  return ops;
}

/** get-function-configuration --output text 결과 → IP 목록. 없음(None)·빈 값은 빈 목록 */
export function parseCurrentList(text) {
  const s = String(text ?? '').trim();
  if (s === '' || s === 'None') return [];
  return [...new Set(s.split(',').map((x) => x.trim()))].filter(Boolean);
}

/**
 * 현재 목록에 add/remove를 차례로 적용한다. 이미 있는 IP 추가·없는 IP 삭제는 세지 않는다.
 * @returns {{ list: string[], added: number, removed: number, skipped: number }}
 */
export function applyExemptOps(current, ops) {
  const list = [...new Set(current)];
  let added = 0;
  let removed = 0;
  let skipped = 0;
  for (const { op, ip } of ops) {
    const i = list.indexOf(ip);
    if (op === 'add') {
      if (i >= 0) skipped++;
      else {
        list.push(ip);
        added++;
      }
    } else if (i >= 0) {
      list.splice(i, 1);
      removed++;
    } else skipped++;
  }
  return { list, added, removed, skipped };
}

/** 콘솔용 요약(IP는 넣지 않는다) */
export function summarize({ list, added, removed, skipped }) {
  const extra = skipped ? `, 변화 없음 ${skipped}` : '';
  return `차단 예외 IP: ${list.length}개(추가 ${added}, 삭제 ${removed}${extra})`;
}
