#!/usr/bin/env python3
"""전용 화면 측정용 큰 시험 노트(약 550 KB)를 만든다. 고정 시드라 언제나 같은 글이 나온다.

사용: python3 make-large-note.py <출력 파일> [목표 KB, 기본 550]
"""
import random
import sys

WORDS = (
    "도서관 노트 정리 학습 질문 답변 요약 개념 예시 연습 문제 풀이 복습 계획 일정 "
    "자료 참고 링크 그림 표 코드 수식 설명 핵심 내용 정의 성질 증명 결과 비교 차이 "
    "장점 단점 방법 순서 단계 기록 메모 생각 아이디어 검토 확인 수정 추가 삭제"
).split()


def sentence(rng):
    n = rng.randint(6, 16)
    words = [rng.choice(WORDS) for _ in range(n)]
    if rng.random() < 0.3:
        i = rng.randrange(n)
        words[i] = f"**{words[i]}**"
    if rng.random() < 0.2:
        i = rng.randrange(n)
        words[i] = f"`{words[i]}`"
    return " ".join(words) + "."


def section(rng, idx):
    out = [f"## {idx}. {rng.choice(WORDS)} {rng.choice(WORDS)}\n"]
    for _ in range(rng.randint(2, 4)):
        out.append(" ".join(sentence(rng) for _ in range(rng.randint(3, 6))) + "\n")
    out.append("".join(f"- {sentence(rng)}\n" for _ in range(rng.randint(2, 5))))
    if rng.random() < 0.4:
        out.append("```python\n" + "".join(f"x{j} = {j} * {rng.randint(1, 9)}\n" for j in range(5)) + "```\n")
    if rng.random() < 0.3:
        out.append("| 항목 | 값 |\n|---|---|\n" + "".join(f"| {rng.choice(WORDS)} | {rng.randint(1, 99)} |\n" for _ in range(4)))
    return "\n".join(out)


def main():
    path = sys.argv[1]
    target = int(sys.argv[2]) * 1024 if len(sys.argv) > 2 else 550 * 1024
    rng = random.Random(20261223)
    parts = ["# 큰 시험 노트\n\n"]
    size, idx = len(parts[0].encode()), 1
    while size < target:
        s = section(rng, idx) + "\n"
        parts.append(s)
        size += len(s.encode())
        idx += 1
    with open(path, "w", encoding="utf-8") as f:
        f.write("".join(parts))
    print(f"{path}: {size} bytes, {idx - 1} sections")


if __name__ == "__main__":
    main()
