"""虎牙媒体进程取流的换线与状况上报：假的 cache.php 和 HS / TX 应答，不连虎牙、不起 FFmpeg。"""
import email.message
import importlib.util
import io
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1] / 'extractors/huya-live'
spec = importlib.util.spec_from_file_location('huya_remux_test', ROOT / 'remux.py')
remux = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remux)
remux.SWITCH_DELAY = 0


def row(line, host):
    return {'sCdnType': line, 'sFlvUrl': f'http://{host}/src/', 'sStreamName': 'abc',
            'sFlvUrlSuffix': 'flv', 'sFlvAntiCode': f'wsSecret={line.lower()}&wsTime=1'}


def room_json(live=True, rows=None):
    return {'data': {
        'realLiveStatus': 'ON' if live else 'OFF',
        'stream': {'baseSteamInfoList': rows if rows is not None else [
            row('AL', 'al.flv.huya.com'), row('TX', 'tx.flv.huya.com'), row('HS', 'hs.flv.huya.com'),
        ]},
    }}


def flv_bytes():
    # 一个音频配置包和一个音频帧就够 FlvJoiner 吃完一轮
    def tag(kind, stamp, body):
        size = len(body)
        head = bytes([kind]) + size.to_bytes(3, 'big') + (stamp & 0xFFFFFF).to_bytes(3, 'big') + bytes([stamp >> 24]) + b'\0\0\0'
        return head + body + (11 + size).to_bytes(4, 'big')
    return (b'FLV\x01\x05\0\0\0\x09' + b'\0\0\0\0'
            + tag(8, 0, bytes([0xAF, 0, 0x12, 0x10])) + tag(8, 40, bytes([0xAF, 1, 0x21])))


class Reply(io.BytesIO):
    def read1(self, size=-1):
        return self.read(size)


class FakeMux:
    def __init__(self):
        self.stdin = io.BytesIO()

    def poll(self):
        return None


class Huya:
    """按地址回假应答；refuse 里的线路（'HS'、'TX'）回 HTTP 403。"""

    def __init__(self, refuse=(), live=True, rows=None):
        self.refuse = set(refuse)
        self.live = live
        self.rows = rows
        self.media = []
        self.lock = threading.Lock()

    def urlopen(self, req, timeout=None):
        url = req.full_url
        if url.startswith('https://mp.huya.com/cache.php?'):
            return Reply(json.dumps(room_json(self.live, self.rows)).encode())
        address = urlsplit(url)
        line = address.hostname.split('.')[0].upper()
        assert address.path == '/src/abc.flv', address
        assert f'wsSecret={line.lower()}&' in address.query, address
        with self.lock:
            self.media.append(line)
        if line in self.refuse:
            raise HTTPError(url, 403, 'Forbidden', email.message.Message(), io.BytesIO())
        return Reply(flv_bytes())


def run_until(huya, check, timeout=5):
    """在临时目录跑 ingest，直到 check(状况, 取过的线路) 成立。返回 (status.txt 内容, 取过的线路)。"""
    remux.STOP.clear()
    remux.urlopen = huya.urlopen
    with tempfile.TemporaryDirectory() as folder:
        status = remux.Status(Path(folder) / 'status.txt')
        worker = threading.Thread(target=remux.ingest, args=('825801', FakeMux(), status), daemon=True)
        worker.start()
        deadline = time.monotonic() + timeout
        try:
            while time.monotonic() < deadline:
                with huya.lock:
                    media = list(huya.media)
                if check(status, media):
                    path = Path(folder) / 'status.txt'
                    return (path.read_text() if path.exists() else ''), media
                time.sleep(0.01)
            raise AssertionError(f'超时：状况「{status.text}」，取过 {media}')
        finally:
            remux.STOP.set()
            worker.join(3)
            assert not worker.is_alive()


class RemuxTest(unittest.TestCase):
    def test_hs_is_used_first(self):
        text, media = run_until(Huya(), lambda status, media: len(media) >= 2)
        self.assertEqual(media[:2], ['HS', 'HS'])
        self.assertEqual(text, '')

    def test_room_refused_on_hs_moves_to_tx(self):
        # 825801、23740156：HS 一直回 403，TX 给
        text, media = run_until(Huya(refuse={'HS'}), lambda status, media: media.count('TX') >= 2)
        self.assertEqual(media[:3], ['HS', 'TX', 'TX'])
        self.assertEqual(text, '')

    def test_both_lines_refused_reports_and_backs_off_from_hs(self):
        text, media = run_until(Huya(refuse={'HS', 'TX'}), lambda status, media: status.text != '')
        self.assertEqual(media, ['HS', 'TX'])
        self.assertEqual(text, 'TX 线路拒绝取流（HTTP 403），15 秒后自动重试')

    def test_hs_failure_before_first_frame_moves_to_tx(self):
        for failure in ['timeout', 'empty', '503']:
            class Faulty(Huya):
                def urlopen(self, req, timeout=None):
                    reply = super().urlopen(req, timeout)
                    if urlsplit(req.full_url).hostname == 'hs.flv.huya.com':
                        if failure == 'timeout':
                            raise TimeoutError()
                        if failure == '503':
                            raise HTTPError(req.full_url, 503, 'Busy', email.message.Message(), io.BytesIO())
                        return Reply(b'')
                    return reply
            _, media = run_until(Faulty(), lambda status, media: 'TX' in media)
            self.assertEqual(media[:2], ['HS', 'TX'])

    def test_room_without_hs_goes_straight_to_tx(self):
        huya = Huya(rows=[row('AL', 'al.flv.huya.com'), row('TX', 'tx.flv.huya.com')])
        _, media = run_until(huya, lambda status, media: len(media) >= 2)
        self.assertEqual(media[:2], ['TX', 'TX'])

    def test_worked_line_refused_later_is_not_switched(self):
        source = remux.RoomSource('825801')
        source.worked = True
        self.assertFalse(source.switch())
        self.assertEqual(source.line, 'HS')

    def test_offline_room_is_reported_at_once(self):
        text, media = run_until(Huya(live=False), lambda status, media: status.text != '')
        self.assertEqual(text, '房间未开播')
        self.assertEqual(media, [])

    def test_room_without_hs_or_tx_is_reported(self):
        text, media = run_until(Huya(rows=[row('AL', 'al.flv.huya.com')]), lambda status, media: status.text != '')
        self.assertEqual(text, '房间没有 HS、TX 线路')
        self.assertEqual(media, [])


if __name__ == '__main__':
    unittest.main()
