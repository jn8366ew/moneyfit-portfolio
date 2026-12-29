"""가상 금융 파일 fixture 생성기.

이 폴더의 CSV 네 개를 바이트 단위로 다시 만든다. 모든 값은 지어낸 값이다.
실제 거래를 이 파일에 넣지 않는다.

    python generate.py          # CSV를 다시 쓴다
    python generate.py --check  # 쓰지 않고 현재 파일과 같은지만 확인한다

표준 라이브러리만 쓴다. 출력은 CRLF, 현대카드는 CP949, 하나은행은 UTF-8 BOM이다.
"""

from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CRLF = "\r\n"


def won(amount: int) -> str:
    """천 단위 쉼표가 있는 금액은 큰따옴표로 감싼다."""
    text = f"{amount:,}"
    return f'"{text}"' if "," in text else text


def row(cells: list[str]) -> str:
    return ",".join(cells) + CRLF


# ---------------------------------------------------------------------------
# 현대카드 국내 이용내역: 같은 카드 한 장의 거래, 최신순
# (날짜, 시각, 가맹점명, 금액, 할부개월[0이면 일시불], 승인번호)
# ---------------------------------------------------------------------------
CARD_TX = [
    ("2026-04-03", "18:30", "가상카페 한강점", 4_500, 0, "66120045"),
    ("2026-03-27", "7:45", "가상약국", 12_800, 0, "02233415"),
    ("2026-03-21", "11:02", "가상헬스", 450_000, 6, "07760021"),
    ("2026-03-20", "20:15", "가상분식", 4_500, 0, "41207733"),
    ("2026-03-16", "9:00", "가상카페 한강점", 4_500, 0, "52019984"),
    ("2026-03-14", "21:03", "가상서점", 1_250_000, 0, "47781236"),
    ("2026-03-10", "13:15", "가상분식", 4_500, 0, "05567102"),
    ("2026-03-10", "8:07", "가상카페 한강점", 4_500, 0, "31200461"),
    ("2026-03-10", "8:07", "가상카페 한강점", 4_500, 0, "31200458"),
    ("2026-03-05", "19:42", "가상마트 온라인", 128_400, 0, "20994715"),
    ("2026-03-02", "12:31", "가상식당 본점", 9_000, 0, "10583920"),
    ("2026-03-02", "8:05", "가상카페 한강점", 4_500, 0, "00412873"),
    ("2026-02-27", "0:05", "가상편의점", 3_200, 0, "00000731"),
    ("2026-02-21", "15:20", "가상가전", 360_000, 3, "08812340"),
]

CARD_HEADER = [
    "승인일", "승인시각", "카드구분", "카드종류", "가맹점명", "승인금액",
    "이용구분", "할부개월", "승인번호", "취소일", "승인구분",
]
CARD_WIDTH = len(CARD_HEADER) + 1  # 열 제목과 거래 행 뒤에 빈 칸 하나


def card_file(start: str, end: str) -> bytes:
    txs = [t for t in CARD_TX if start <= t[0] <= end]
    blank = [""] * (CARD_WIDTH - 1)
    lines = [
        row(["가상카드 국내 이용내역", *blank]),
        row(["※ 가상 안내 문구입니다", *blank]),
        row([*CARD_HEADER, ""]),
    ]
    for date, time, merchant, amount, months, approval in txs:
        y, m, d = date.split("-")
        kind = "할부" if months else "일시불"
        lines.append(row([
            f"{y}년 {m}월 {d}일", time, "본인", "가상카드", merchant, won(amount),
            kind, str(months), approval, "-", "전표접수", "",
        ]))
    lump = [t for t in txs if not t[4]]
    inst = [t for t in txs if t[4]]
    for label, group in (
        (f"국내 일시불 소계 {len(lump)}건", lump),
        (f"할부 소계 {len(inst)}건", inst),
        (f"총 합계 소계 {len(txs)}건", txs),
    ):
        total = sum(t[3] for t in group)
        lines.append(row(["-", "", "", "", label, won(total), "", "", "", "", "", ""]))
    return "".join(lines).encode("cp949")


# ---------------------------------------------------------------------------
# 하나은행 거래내역: 같은 계좌 하나, 오래된 순으로 적고 잔액을 계산한다
# (거래일시, 구분, 적요, 출금액, 입금액)
# ---------------------------------------------------------------------------
BANK_OPENING_BALANCE = 3_000_000
BANK_TX = [
    ("2026-02-02 09:12:44", "자동이체", "가상임대 월세", 500_000, 0),
    ("2026-02-05 10:00:00", "입금", "가상회사 급여", 0, 2_800_000),
    ("2026-02-14 13:20:05", "체크카드", "", 7_000, 0),
    ("2026-02-25 07:00:00", "자동이체", "현대카드 대금", 380_000, 0),
    ("2026-03-02 09:12:44", "자동이체", "가상임대 월세", 500_000, 0),
    ("2026-03-03 08:05:31", "체크카드", "가상카페 한강점", 5_000, 0),
    ("2026-03-05 10:00:00", "입금", "가상회사 급여", 0, 2_800_000),
    ("2026-03-10 12:30:15", "체크카드", "가상분식", 8_000, 0),
    ("2026-03-10 12:30:48", "체크카드", "가상분식", 8_000, 0),
    ("2026-03-15 07:00:00", "자동이체", "현대카드 대금", 420_000, 0),
    ("2026-03-16 09:00:00", "이체", "내 가상적금", 200_000, 0),
    ("2026-03-16 09:00:00", "이체", "가상인A", 30_000, 0),
    ("2026-03-18 14:22:09", "이체", "가상모임통장", 10_000, 0),
    ("2026-03-18 14:22:09", "이체", "가상모임통장", 10_000, 0),
    ("2026-03-19 15:40:00", "입금", "가상환급", 0, 12_000),
    ("2026-03-19 21:05:10", "체크카드", "", 3_500, 0),
    ("2026-03-25 20:11:37", "체크카드", "가상마트 온라인", 45_300, 0),
    ("2026-03-31 23:59:58", "자동이체", "가상통신", 55_000, 0),
    ("2026-04-02 09:12:44", "자동이체", "가상임대 월세", 500_000, 0),
    ("2026-04-05 10:00:00", "입금", "가상회사 급여", 0, 2_800_000),
]

BANK_HEADER = ["거래일시", "구분", "적요", "출금액", "입금액", "잔액", "거래점"]
BANK_WIDTH = len(BANK_HEADER) + 2  # 열 제목과 거래 행 뒤에 빈 칸 두 개


def bank_ledger() -> list[tuple[str, str, str, int, int, int]]:
    balance = BANK_OPENING_BALANCE
    out = []
    for when, kind, memo, out_amt, in_amt in BANK_TX:
        balance += in_amt - out_amt
        out.append((when, kind, memo, out_amt, in_amt, balance))
    return out


def bank_file(start: str, end: str, commas: bool) -> bytes:
    fmt = won if commas else str
    txs = [t for t in bank_ledger() if start <= t[0][:10] <= end]
    txs.reverse()  # 최신순
    closing = txs[0][5]
    blank = [""] * (BANK_WIDTH - 1)
    lines = [
        row(["가상은행 거래내역 조회", *blank]),
        row([""] * BANK_WIDTH),
        row(["계좌번호", "000-000000-00000", "", "예금종류", "가상입출금통장", "",
             "조회기간", f"{start} ~ {end}", ""]),
        row(["잔액", fmt(closing), "", "기타", "0", "", "", "", ""]),
        row([""] * BANK_WIDTH),
        row([*BANK_HEADER, "", ""]),
    ]
    for when, kind, memo, out_amt, in_amt, balance in txs:
        lines.append(row([when, kind, memo, fmt(out_amt), fmt(in_amt), fmt(balance),
                          "가상지점", "", ""]))
    lines.append(row(["", "", "합 계", fmt(sum(t[3] for t in txs)),
                      fmt(sum(t[4] for t in txs)), fmt(closing), "", "", ""]))
    return "".join(lines).encode("utf-8-sig")


FILES = {
    "hyundai-card-a.csv": lambda: card_file("2026-02-21", "2026-03-16"),
    "hyundai-card-b.csv": lambda: card_file("2026-03-10", "2026-04-03"),
    "hana-bank-a.csv": lambda: bank_file("2026-02-01", "2026-03-20", commas=False),
    "hana-bank-b.csv": lambda: bank_file("2026-03-15", "2026-04-10", commas=True),
}


def main(argv: list[str]) -> int:
    check = "--check" in argv
    differ = []
    for name, build in FILES.items():
        data = build()
        path = HERE / name
        if check:
            if not path.exists() or path.read_bytes() != data:
                differ.append(name)
        else:
            path.write_bytes(data)
            print(f"wrote {name} ({len(data)} bytes)")
    if check:
        if differ:
            print("다름: " + ", ".join(differ))
            return 1
        print("모든 fixture가 생성 결과와 같다")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
