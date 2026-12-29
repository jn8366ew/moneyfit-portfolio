// 원화는 DB에서 bigint이고 API에서는 정수 문자열이다. JS number로 바꾸면 큰 값이 달라진다.
// 소비 합계는 환불이 더 크면 음수일 수 있다.
const KRW_PATTERN = /^(0|-?[1-9][0-9]*)$/

/** 정수 문자열을 검증해 bigint로 바꾼다. 공백, 자릿수 구분, 소수, 지수 표기, 앞의 0과 +는 받지 않는다. */
export function parseKrw(value: string): bigint {
  if (typeof value !== 'string' || !KRW_PATTERN.test(value)) {
    throw new TypeError('원화 금액은 정수 문자열이어야 합니다.')
  }
  return BigInt(value)
}

export function formatKrw(value: bigint): string {
  return value.toString()
}
