import runpy
import unittest
from pathlib import Path


validate = runpy.run_path(str(Path(__file__).parents[1] / 'prepare-browser-config.py'))['validate']
snapshot = {'snapshot_url': 'https://seeds.example.org/netdb', 'snapshot_sha256': '1' * 64}
bridge = {'forwarder_url': 'wss://bridge.example.org/stream', 'capability': 'a' * 43}
rtc = {'webrtc_url': 'wss://bridge.example.org/rtc', 'rtc_ice_policy': 'relay', 'rtc_ice_servers': [
    {'urls': ['turns:turn.example.org:5349'], 'username': 'user', 'credential': 'temporary'}]}


class BrowserConfig(unittest.TestCase):
    def test_publish_order_with_either_both_or_neither_service(self):
        order = ['raw', 'webrtc', 'wss']
        for fields in [{}, bridge, {**rtc, 'capability': bridge['capability']}, {**bridge, **rtc}]:
            with self.subTest(fields=fields):
                config = {**snapshot, 'transports': order, **fields}
                self.assertEqual(validate(config), config)

    def test_tor_has_no_forwarder(self):
        for route in [{'transport': 'tor'}, {'transports': ['raw', 'tor']}]:
            config = {**snapshot, **route}
            self.assertEqual(validate(config), config)
            for field in [{'forwarder_url': bridge['forwarder_url']}, {'capability': bridge['capability']},
                          {'webrtc_url': rtc['webrtc_url']}, {'transports': ['tor', 'tor']}]:
                with self.subTest(route=route, field=field), self.assertRaises(ValueError):
                    validate({**config, **field})

    def test_signed_manifest_and_pinned_archive(self):
        url = 'https://pages.example.org/project/app/snapshots/latest.json'
        signed = {'snapshot_url': url, 'transports': ['raw']}
        self.assertEqual(validate(signed), signed)
        for extra in [{'snapshot_sha256': pin} for pin in [None, '', 'f' * 64]] + [
                {'snapshot_url': other} for other in [snapshot['snapshot_url'], url + '?', url + '#', url + '?v=1',
                url.replace('https:', 'http:'), url.replace('pages.', 'user@pages.'),
                url.replace('pages.', '@pages.'), url.replace('/project', r'\project')]]:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                validate({**signed, **extra})

    def test_reject_invalid_order_or_service(self):
        for extra in [{'transports': []}, {'transports': ['raw', 'raw']}, {'transports': ['ws']},
                      {'transport': 'wss'}, {'webrtc_url': bridge['forwarder_url']},
                      {'webrtc_url': rtc['webrtc_url'] + '?key=value'}, {'capability': ''},
                      {'rtc_ice_servers': []}]:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                validate({**snapshot, 'transports': ['webrtc', 'wss'], **bridge, **rtc, **extra})

    def test_legacy_config_still_requires_its_endpoint(self):
        self.assertEqual(validate({**snapshot, **bridge}), {**snapshot, **bridge})
        with self.assertRaises(ValueError):
            validate({**snapshot, 'transport': 'webrtc', 'capability': bridge['capability']})


if __name__ == '__main__':
    unittest.main()
