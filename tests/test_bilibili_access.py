import importlib.util
from pathlib import Path
import tempfile

MODULE = Path(__file__).parents[1] / "scripts" / "bilibili_access.py"
spec = importlib.util.spec_from_file_location("bilibili_access", MODULE)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class Response:
    def __init__(self, data):
        self.data = data
        self.status_code = 200

    def raise_for_status(self):
        pass

    def json(self):
        return self.data


class FakeSession:
    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []
        self.headers = {}

    def get(self, url, params=None, timeout=None):
        self.calls.append((url, params))
        data = self.answers.pop(0)
        return Response(data)


def test_comment_fallback():
    api = module.BiliAccess.__new__(module.BiliAccess)
    api.session = FakeSession([
        {"code": 0, "data": {"aid": 123, "title": "demo"}},
        {"code": -352, "message": "-352"},
        {"code": 0, "data": {"replies": [{"content": {"message": "评论"}, "replies": []}]}},
    ])
    result = api.comments("BV0000000001")
    assert result[0]["message"] == "评论"
    assert api.session.calls[-1][0].endswith("/x/v2/reply")
    assert api.session.calls[-1][1]["ps"] == 20


def test_qr_success_and_expiry():
    api = module.BiliAccess.__new__(module.BiliAccess)
    api.session = FakeSession([
        {"code": 86101, "data": {"code": 86101}},
        {"code": 0, "data": {"code": 0, "url": "https://example.com/?SESSDATA=TEST_ONLY&bili_jct=TEST_ONLY&DedeUserID=1"}},
    ])
    with tempfile.TemporaryDirectory() as folder:
        module.HOME = Path(folder)
        module.time.sleep = lambda _: None
        result = api.qr_wait("temporary-key")
        assert result["logged_in"] is True
        cookie = Path(result["cookie_file"]).read_text(encoding="utf-8")
        assert "SESSDATA" in cookie and "bili_jct" in cookie and "DedeUserID" in cookie
    api.session = FakeSession([{"code": 86090, "data": {"code": 86090}}])
    try:
        api.qr_wait("expired-key")
    except module.BiliError as exc:
        assert "失效" in str(exc)
    else:
        raise AssertionError("expired QR must fail")


def test_formats_cookie_file():
    import sys
    import types
    captured = {}

    class FakeYoutubeDL:
        def __init__(self, options):
            captured["options"] = options

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def extract_info(self, url, download=False):
            return {"formats": [{"height": 1080}]}

    module.importlib.util.find_spec = lambda _: True
    sys.modules["yt_dlp"] = types.SimpleNamespace(YoutubeDL=FakeYoutubeDL)
    api = module.BiliAccess()
    with tempfile.TemporaryDirectory() as folder:
        cookie = Path(folder) / "cookies.txt"
        cookie.write_text("# test", encoding="utf-8")
        result = api.formats("BV0000000001", browser="edge", cookie_file=cookie)
        assert result["has_1080p"] is True
        assert captured["options"]["cookiefile"] == str(cookie)
        assert "cookiesfrombrowser" not in captured["options"]


if __name__ == "__main__":
    test_comment_fallback()
    test_qr_success_and_expiry()
    test_formats_cookie_file()
    print("bilibili_access tests passed")
