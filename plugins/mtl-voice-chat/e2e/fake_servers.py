"""Fake servers for the voice chat browser check (runs on the Mac, next to the app server).

One port serves:
  GET  /plugins-index.json, /<file>.zip   the local plugin index and package (from --static)
  POST /v1/chat/completions               fake chat provider (OpenAI-compatible SSE stream)
  POST /v1/audio/transcriptions           fake STT: always the same text
  POST /v1/audio/speech                   fake TTS: a short silent MP3

Standard library only. Usage: python3 fake_servers.py --port 9101 --static <dir>
"""
import argparse
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

QUESTION = "트랜스포머에서 어텐션이 뭐야?"
ANSWER = "어텐션은 문장 안의 단어들이 서로 얼마나 관련 있는지 계산하는 방법이에요. 중요한 단어에 더 집중하게 해 줍니다."
SUMMARY = "### 핵심 아이디어\n- 어텐션은 단어 사이의 관련도를 계산한다\n\n### 할 일\n- 없음"


def silent_mp3(frames: int = 20) -> bytes:
    """MPEG-1 Layer III, 128 kbps, 44.1 kHz, mono; all-zero side info decodes as silence (~0.5 s)."""
    header = bytes([0xFF, 0xFB, 0x90, 0xC0])
    frame_len = 144 * 128000 // 44100  # 417 bytes, no padding
    return (header + bytes(frame_len - 4)) * frames


MP3 = silent_mp3()


class Handler(BaseHTTPRequestHandler):
    static_dir = "."
    log = []

    def log_message(self, fmt, *args):  # quieter: one line per request on stderr
        sys.stderr.write("fake: " + (fmt % args) + "\n")

    def _send(self, code, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        name = os.path.basename(self.path.split("?")[0])
        path = os.path.join(self.static_dir, name)
        if name and os.path.isfile(path):
            with open(path, "rb") as f:
                data = f.read()
            ctype = "application/json" if name.endswith(".json") else "application/zip"
            self._send(200, data, ctype)
        else:
            self._send(404, b"not found", "text/plain")

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        p = self.path.split("?")[0]
        if p.endswith("/audio/transcriptions"):
            Handler.log.append(("stt", len(body)))
            self._send(200, json.dumps({"text": QUESTION}).encode(), "application/json")
        elif p.endswith("/audio/speech"):
            req = json.loads(body or b"{}")
            Handler.log.append(("tts", req.get("input", "")))
            self._send(200, MP3, "audio/mpeg")
        elif p.endswith("/chat/completions"):
            req = json.loads(body or b"{}")
            last = (req.get("messages") or [{}])[-1].get("content", "")
            text = SUMMARY if ("정리해 주세요" in last or "Summarize" in last) else ANSWER
            Handler.log.append(("chat", last[:40]))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            step = 12
            for i in range(0, len(text), step):
                chunk = {"choices": [{"index": 0, "delta": {"content": text[i : i + step]}}]}
                self.wfile.write(f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode())
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        else:
            self._send(404, b"not found", "text/plain")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=9101)
    ap.add_argument("--static", default=".")
    a = ap.parse_args()
    Handler.static_dir = a.static
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    print(f"fake servers on http://127.0.0.1:{a.port}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
