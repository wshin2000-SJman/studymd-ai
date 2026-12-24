"""Helpers shared by the phone browser checks (run inside the Playwright container, see run.sh).

The phone host server only answers to Host 127.0.0.1, so a small TCP forwarder in this container
passes the bytes to the Mac. Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR, WORK
"""
import asyncio
import os
import threading
import time

PORT = int(os.environ["MTL_PORT"])
LAUNCH = os.environ["MTL_LAUNCH_URL"]
NOTES = os.environ["NOTES_DIR"]
WORK = os.environ["WORK"]

# A phone-size screen with touch (Pixel-like 393x851).
VIEWPORT = {"width": 393, "height": 851}


def start_forwarder(port: int, target_host: str) -> None:
    async def pipe(r, w):
        try:
            while data := await r.read(65536):
                w.write(data)
                await w.drain()
        except Exception:
            pass
        finally:
            w.close()

    async def handle(cr, cw):
        try:
            tr, tw = await asyncio.open_connection(target_host, port)
        except Exception:
            cw.close()
            return
        await asyncio.gather(pipe(cr, tw), pipe(tr, cw))

    async def main():
        srv = await asyncio.start_server(handle, "127.0.0.1", port)
        async with srv:
            await srv.serve_forever()

    threading.Thread(target=lambda: asyncio.run(main()), daemon=True).start()
    time.sleep(0.5)


def path(rel):
    return os.path.join(NOTES, rel)


def read(rel):
    with open(path(rel), "rb") as f:
        return f.read()


def write(rel, text):
    with open(path(rel), "w", encoding="utf-8", newline="") as f:
        f.write(text)


def write_bytes(rel, data):
    os.makedirs(os.path.dirname(path(rel)) or NOTES, exist_ok=True)
    with open(path(rel), "wb") as f:
        f.write(data)


def exists(rel):
    return os.path.exists(path(rel))


def fresh_link(timeout=30):
    """A new single-use launch link from the running host (a second tab needs its own token)."""
    req = os.path.join(WORK, "req-link")
    out = req + ".link"
    if os.path.exists(out):
        os.remove(out)
    open(req, "w").close()
    end = time.time() + timeout
    while time.time() < end:
        if os.path.exists(out):
            with open(out) as f:
                link = f.read().strip()
            if link:
                return link
        time.sleep(0.2)
    raise AssertionError("no fresh launch link from the host")


def ok(msg):
    print(f"ok  {msg}", flush=True)
