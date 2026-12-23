"""Join successive HS (or TX) FLV responses and publish one sliding HLS playlist per room."""
import json
import math
import os
import signal
import subprocess
import sys
import threading
import time
from collections import deque
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

# 与普通版取址和媒体请求保持相同的直连策略，仅作用于虎牙子进程。
urlopen = build_opener(ProxyHandler({})).open

STOP = threading.Event()
WINDOW = 48
MAX_BUFFER_SECONDS = 24
HEADERS = {"User-Agent": "IPTV/1.0"}
# 首选 HS；HS 不给的房间（有的房间 HS 一直回 403，issue #269）改走 TX
LINES = ("HS", "TX")
# 换线前隔这么久，别连着打
SWITCH_DELAY = 1
# 线路不给这个房间时回的状态码：遇到这几个就换下一条线路
REFUSED = (403, 404, 408, 429)


class RoomError(ValueError):
    """原因确定、重试也不会马上好的状况（未开播、没有可用线路），直接告诉播放器。"""


def room_source(room):
    """各线路原画的 FLV 地址：{"HS": url, "TX": url}，只含房间列出的、地址正常的线路。"""
    query = urlencode({"m": "Live", "do": "profileRoom", "roomid": room})
    req = Request("https://mp.huya.com/cache.php?" + query, headers=HEADERS)
    with urlopen(req, timeout=8) as res:
        info = json.load(res)["data"]
    if info.get("realLiveStatus") != "ON":
        raise RoomError("房间未开播")
    urls = {}
    for row in info["stream"]["baseSteamInfoList"]:
        line = row.get("sCdnType")
        if line not in LINES or line in urls:
            continue
        base = row["sFlvUrl"].rstrip("/")
        address = urlsplit(base)
        if address.scheme not in ("http", "https") or not (address.hostname or "").endswith(".huya.com"):
            continue
        urls[line] = base + "/" + row["sStreamName"] + "." + row["sFlvUrlSuffix"] + "?" + row["sFlvAntiCode"]
    if not urls:
        raise RoomError("房间没有 HS、TX 线路")
    return urls


class RoomSource:
    """先走 HS；这次播放里 HS 还没取到过就被拒，换 TX。取到过的线路中途被拒按退避等，不换线。"""

    def __init__(self, room):
        self.room = room
        self.url = None
        self.available = set(LINES)
        self.fetched = 0
        self.line = LINES[0]
        self.worked = False

    def current(self):
        if self.url is None or time.monotonic() - self.fetched >= 1:
            urls = room_source(self.room)
            self.available = set(urls)
            if self.line not in urls:
                # 这条线路这会儿没列出来：用房间列出的下一条，没有就从头
                later = [line for line in LINES[LINES.index(self.line) + 1:] if line in urls]
                self.line = (later or [line for line in LINES if line in urls])[0]
            self.url = urls[self.line]
            self.fetched = time.monotonic()
        return self.url

    def switch(self):
        """换下一条线路；当前线路取到过、或已是最后一条时不换，返回 False。"""
        later = [line for line in LINES[LINES.index(self.line) + 1:] if line in self.available]
        if self.worked or not later:
            return False
        self.line = later[0]
        self.url = None
        return True

    def restart(self):
        """各线路都被拒：退避之后从 HS 重新试。"""
        if not self.worked:
            self.line = LINES[0]
        self.url = None


class Status:
    """给网关看的当前状况（空 = 正常）。播放器还没拿到画面时，网关据此马上回 503 并说明原因，不干等。"""

    def __init__(self, path="status.txt"):
        self.path = Path(path)
        self.text = ""

    def set(self, text):
        if text == self.text:
            return
        temp = self.path.with_suffix(".tmp")
        temp.write_text(text)
        os.replace(temp, self.path)
        self.text = text


class FlvJoiner:
    def __init__(self, pipe):
        self.pipe = pipe
        self.started = False
        self.last_dts = {}
        self.config = {}

    def read(self, media):
        header = media.read(9)
        if len(header) != 9 or header[:4] != b'FLV\x01':
            raise ValueError("响应缺少 FLV 头")
        offset = int.from_bytes(header[5:9], 'big')
        if not 9 <= offset <= 65536:
            raise ValueError("FLV 头长度无效")
        extra = media.read(offset - 9 + 4)
        if len(extra) != offset - 9 + 4:
            return
        if not self.started:
            self.pipe.write(header + extra)
            self.started = True
        buf = bytearray()
        while not STOP.is_set():
            block = media.read1(128 * 1024)
            if not block:
                return
            buf.extend(block)
            at = 0
            while len(buf) - at >= 15:
                size = int.from_bytes(buf[at + 1:at + 4], 'big')
                end = at + 15 + size
                if end > len(buf):
                    break
                kind = buf[at]
                if kind in (8, 9) and size >= 2:
                    first, packet = buf[at + 11:at + 13]
                    stamp = (buf[at + 7] << 24) + int.from_bytes(buf[at + 4:at + 7], 'big')
                    config = packet == 0 and (kind == 9 or first >> 4 == 10)
                    if config:
                        value = buf[at + 11:end - 4]
                        if self.config.get(kind) != value:
                            self.config[kind] = value
                            self.pipe.write(buf[at:end])
                    elif (kind != 9 or packet == 1) and stamp > self.last_dts.get(kind, -1):
                        if kind != 9 or kind in self.last_dts or first >> 4 == 1:
                            self.last_dts[kind] = stamp
                            self.pipe.write(buf[at:end])
                at = end
            del buf[:at]
            self.pipe.flush()


def retry_after(reply):
    value = reply.headers.get("Retry-After", "")
    if value.isdecimal():
        return int(value)
    try:
        return max(0, parsedate_to_datetime(value).timestamp() - time.time())
    except (ValueError, TypeError, OverflowError):
        return 0


def ingest(room, mux, status=None):
    joiner = FlvJoiner(mux.stdin)
    source = RoomSource(room)
    status = status or Status()
    denied = failed = 0
    while not STOP.is_set() and mux.poll() is None:
        try:
            url = source.current()
            req = Request(url, headers={**HEADERS, "Accept": "video/x-flv"})
            with urlopen(req, timeout=5) as media:
                denied = failed = 0
                status.set("")
                try:
                    joiner.read(media)
                finally:
                    source.worked = bool(joiner.last_dts)
                if not source.worked:
                    raise ValueError("线路未返回媒体数据")
        except HTTPError as error:
            with error:
                wait = retry_after(error)
            refused = source.line
            if source.url and (error.code in REFUSED or error.code >= 500) and source.switch():
                print(f"{refused} 线路不给这个房间的流（HTTP {error.code}），改走 {source.line} 线路", file=sys.stderr, flush=True)
                STOP.wait(max(SWITCH_DELAY, wait))
                continue
            delay = max((15, 30, 60, 120, 240, 300)[min(denied, 5)], wait)
            denied += 1
            source.restart()
            status.set(f"{refused} 线路拒绝取流（HTTP {error.code}），{delay:g} 秒后自动重试")
            print(f"{refused} 线路 HTTP {error.code}，{delay:g} 秒后重新查询房间", file=sys.stderr, flush=True)
            STOP.wait(delay)
        except BrokenPipeError:
            return
        except RoomError as error:
            status.set(str(error))
            print(f"未取得新媒体（{error}）", file=sys.stderr, flush=True)
            STOP.wait(2)
        except (OSError, ValueError, KeyError, TypeError) as error:
            previous = source.line
            if source.url and source.switch():
                print(f"{previous} 起播失败（{type(error).__name__}），改走 {source.line} 线路", file=sys.stderr, flush=True)
                STOP.wait(SWITCH_DELAY)
                continue
            source.restart()
            # 网络抖一下常有，连着几次都不通再告诉播放器
            failed += 1
            if failed >= 3:
                status.set(f"连不上虎牙（{type(error).__name__}），服务器在自动重试")
            print(f"未取得新媒体（{type(error).__name__}）", file=sys.stderr, flush=True)
            STOP.wait(2)


def packet_span(name):
    """FFmpeg may include an upstream outage in EXTINF; measure the actual packets."""
    result = subprocess.run(["ffprobe", "-v", "error", "-show_packets", "-show_entries",
                             "packet=pts_time,duration_time", "-of", "json", name],
                            capture_output=True, check=True, timeout=6)
    times = [(float(p["pts_time"]), float(p.get("duration_time", 0))) for p in
             json.loads(result.stdout)["packets"] if p.get("pts_time") not in (None, "N/A")]
    return max(t + length for t, length in times) - min(t for t, _ in times)


def publish(mux):
    raw = Path("capture.m3u8")
    pending, visible, retained = deque(), deque(), deque()
    mtime, last, breaks, next_break = 0, -1, 0, False
    due = None
    while not STOP.wait(0.08) and mux.poll() is None:
        if not raw.exists():
            continue
        changed = raw.stat().st_mtime_ns
        if changed != mtime:
            duration = 0
            for line in raw.read_text().splitlines():
                if line.startswith("#EXTINF:"):
                    duration = float(line[8:].partition(",")[0])
                elif line.startswith("seg") and line.endswith(".ts"):
                    number = int(line[3:-3])
                    if number <= last:
                        continue
                    if number != last + 1:
                        raise RuntimeError("分片序号不连续")
                    cut = next_break
                    next_break = False
                    if duration > 8:
                        try:
                            span = packet_span(line)
                        except (subprocess.SubprocessError, ValueError, KeyError, OSError):
                            span = duration
                        if 0 < span < duration - 1:
                            next_break, duration = True, span
                    pending.append((number, line, duration, cut))
                    last = number
            mtime = changed
        now = time.monotonic()
        count = 1
        if due is None:
            if len(pending) < 3:
                continue
            count = 3
        elif not pending or (now < due and sum(p[2] for p in pending) <= MAX_BUFFER_SECONDS):
            continue
        for _ in range(count):
            visible.append(pending.popleft())
            if len(visible) > WINDOW:
                expired = visible.popleft()
                breaks += int(expired[3])
                retained.append(expired[1])
        while len(retained) > 12:
            Path(retained.popleft()).unlink(missing_ok=True)
        due = max(now - 0.1, min(due or now, now)) + visible[-1][2]
        target = max(4, math.ceil(max(p[2] for p in visible)))
        lines = ["#EXTM3U", "#EXT-X-VERSION:3", f"#EXT-X-TARGETDURATION:{target}",
                 f"#EXT-X-MEDIA-SEQUENCE:{visible[0][0]}", f"#EXT-X-DISCONTINUITY-SEQUENCE:{breaks}"]
        for _, name, duration, cut in visible:
            if cut:
                lines.append("#EXT-X-DISCONTINUITY")
            lines.extend((f"#EXTINF:{duration:.6f},", name))
        Path("live.tmp").write_text("\n".join(lines) + "\n")
        os.replace("live.tmp", "live.m3u8")


def main():
    # The parent owns this room. A lost parent or idle timeout releases the upstream and FFmpeg.
    def parent_closed():
        os.read(sys.stdin.fileno(), 1)
        STOP.set()
    threading.Thread(target=parent_closed, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: STOP.set())
    args = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
            "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-f", "hls", "-hls_time", "2",
            "-hls_list_size", "180", "-hls_flags", "omit_endlist+temp_file",
            "-hls_segment_filename", "seg%09d.ts", "capture.m3u8"]
    mux = subprocess.Popen(args, stdin=subprocess.PIPE)
    try:
        threading.Thread(target=ingest, args=(sys.argv[1], mux), daemon=True).start()
        publish(mux)
    finally:
        STOP.set()
        mux.terminate()
        try:
            mux.wait(timeout=3)
        except subprocess.TimeoutExpired:
            mux.kill()
            mux.wait()


if __name__ == "__main__":
    main()
