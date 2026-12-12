"""No sockets, browser, credentials or official requests: exercise the worker boundary."""
import argparse
import importlib.util
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
import unittest

ROOT = Path(__file__).resolve().parents[1] / 'extractors/yangshipin/cast'
sys.path.insert(0, str(ROOT))
spec = importlib.util.spec_from_file_location('cast_worker_test', ROOT / 'worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkerTest(unittest.TestCase):
    def test_device_only_routes_and_failure_bookkeeping(self):
        engine = worker.load_engine()
        pool = worker.configure(engine)
        calls = []
        state = types.SimpleNamespace(cache={}, playlist_cache={}, channel_failures={})
        resolver = types.SimpleNamespace(
            state=state, state_lock=threading.RLock(),
            is_channel_in_cooldown=lambda slug: False,
            fetch_channel_playlist=lambda slug, host, proto: calls.append(slug) or '#EXTM3U\n#EXTINF:4,\n/proxy.ts?token=test\n',
        )
        engine.resolver = resolver
        engine.resolver_ready = lambda: True
        engine.ensure_channel = lambda *args: self.fail('must never request JCE/BK fallback')
        engine.fetch_upstream_engine_playlist = lambda *args: self.fail('must never request Node fallback')
        handler = object.__new__(engine.Handler)
        handler.headers = {'Host': '127.0.0.1:12345'}
        output = []
        handler._send = lambda status, *args, **kwargs: output.append(status)
        try:
            for slug in worker.CHANNELS:
                handler.path = '/' + slug + '.m3u8'
                handler.do_GET(head_only=True)
                self.assertEqual(len(calls), 0)
            # Exactly the engine's device-protocol channels; the Node gateway picks which are used.
            self.assertEqual(worker.CHANNELS, frozenset(engine.BACKEND_CHANNELS))
            handler.path = '/cctv8k.m3u8'; handler.do_GET()
            self.assertEqual(calls, ['cctv8k']); self.assertEqual(output[-1], 200)
            handler.path = '/cctv1.m3u8'; handler.do_GET()
            self.assertEqual(calls, ['cctv8k', 'cctv1']); self.assertEqual(output[-1], 200)
            for path in ['/cctv6.m3u8', '/bjws.m3u8', '/epg.xml', '/diag', '/cctv.m3u', '/engine_proxy']:
                handler.path = path; handler.do_GET()
                self.assertEqual(output[-1], 404)
            def fail(*args):
                raise RuntimeError('private upstream information')
            resolver.fetch_channel_playlist = fail
            handler.path = '/cctv8k.m3u8'; handler.do_GET()
            self.assertEqual(output[-1], 503)
            self.assertEqual(state.channel_failures['cctv8k'][2], 1)
            resolver.is_channel_in_cooldown = lambda slug: True
            handler.do_GET()
            self.assertEqual(state.channel_failures['cctv8k'][2], 1)
        finally:
            pool.close()

    def test_ticket_timing_and_previous_ticket_through_failed_refresh(self):
        engine = worker.load_engine()
        pool = worker.configure(engine)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                args = argparse.Namespace(timeout=5.0, insecure_tls=False, meta_json=str(Path(tmp) / 'none.json'),
                                          cache_ttl=60.0, stale_while_refresh_ttl=0.0, refresh_error_cooldown=5.0)
                resolver = engine.Resolver(args)
            # Fewer tickets: the 60 s engine default hits the per-device limit with three channels.
            self.assertEqual((args.cache_ttl, args.stale_while_refresh_ttl, args.refresh_error_cooldown),
                             (600.0, 1800.0, 60.0))
            calls = []
            resolver.fetch_channel_playlist = lambda slug, host, proto: calls.append(slug) or '#EXTM3U\n#EXTINF:4,\n/proxy.ts?token=t\n'
            resolver.is_channel_in_cooldown = lambda slug: True
            engine.resolver = resolver
            engine.resolver_ready = lambda: True
            handler = object.__new__(engine.Handler)
            handler.headers = {'Host': '127.0.0.1:12345'}
            output = []
            handler._send = lambda status, *args, **kwargs: output.append(status)
            now = time.time()
            # A background refresh failed (cooldown recorded) but the previous ticket still plays.
            resolver.state.cache['cctv5'] = engine.ChannelEntry(
                channel='cctv5', final_url='https://example.invalid/live.m3u8', expires_at=now - 60)
            handler.path = '/cctv5.m3u8'; handler.do_GET()
            self.assertEqual(output[-1], 200); self.assertEqual(calls, ['cctv5'])
            # Past the stale window, or no ticket at all: the cooldown refuses as before.
            resolver.state.cache['cctv5'].expires_at = now - 1801
            handler.do_GET()
            self.assertEqual(output[-1], 503); self.assertEqual(calls, ['cctv5'])
            handler.path = '/cctv1.m3u8'; handler.do_GET()
            self.assertEqual(output[-1], 503)
            # A ticket failure the engine already counted is not counted a second time
            # (that made the first failure wait the 60 s second-failure cooldown).
            resolver.is_channel_in_cooldown = lambda slug: False

            def engine_failure(slug, host, proto):
                resolver.state.channel_failures[slug] = (time.time(), 'VDN', 1)
                raise engine.YsptpError('VDN did not return final URL')
            resolver.fetch_channel_playlist = engine_failure
            handler.path = '/cctv13.m3u8'; handler.do_GET()
            self.assertEqual(output[-1], 503)
            self.assertEqual(resolver.state.channel_failures['cctv13'][2], 1)
        finally:
            pool.close()


if __name__ == '__main__':
    unittest.main()
