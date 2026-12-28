import contextlib
import importlib.util
from pathlib import Path
import sys
import tempfile
import types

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


@contextlib.contextmanager
def isolated_home():
    old_home = module.HOME
    with tempfile.TemporaryDirectory() as folder:
        module.HOME = Path(folder)
        try:
            yield Path(folder)
        finally:
            module.HOME = old_home


@contextlib.contextmanager
def fake_ytdlp(factory):
    old_find = module.importlib.util.find_spec
    old_module = sys.modules.get("yt_dlp")
    module.importlib.util.find_spec = lambda _: True
    sys.modules["yt_dlp"] = types.SimpleNamespace(YoutubeDL=factory)
    try:
        yield
    finally:
        module.importlib.util.find_spec = old_find
        if old_module is None:
            sys.modules.pop("yt_dlp", None)
        else:
            sys.modules["yt_dlp"] = old_module


class RecordingYoutubeDL:
    calls = []
    behavior = None

    @classmethod
    def reset(cls, behavior):
        cls.calls = []
        cls.behavior = behavior

    def __init__(self, options):
        self.options = options

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def extract_info(self, url, download=False):
        type(self).calls.append(dict(self.options))
        result = type(self).behavior(self.options)
        if isinstance(result, Exception):
            raise result
        return result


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
    old_sleep = module.time.sleep
    with isolated_home() as home:
        module.time.sleep = lambda _: None
        try:
            result = api.qr_wait("temporary-key")
        finally:
            module.time.sleep = old_sleep
        assert result["logged_in"] is True
        cookie = Path(result["cookie_file"]).read_text(encoding="utf-8")
        assert "SESSDATA" in cookie and "bili_jct" in cookie and "DedeUserID" in cookie
        assert Path(result["cookie_file"]) == home / "bilibili-cookies.txt"
    api.session = FakeSession([{"code": 86090, "data": {"code": 86090}}])
    try:
        api.qr_wait("expired-key")
    except module.BiliError as exc:
        assert "失效" in str(exc)
    else:
        raise AssertionError("expired QR must fail")


def test_formats_cookie_file():
    captured = {}

    class FakeYoutubeDL(RecordingYoutubeDL):
        behavior = None

        def __init__(self, options):
            super().__init__(options)
            captured["options"] = options

        def extract_info(self, url, download=False):
            type(self).calls.append(dict(self.options))
            return {"formats": [{"height": 1080}]}

    module.importlib.util.find_spec = lambda _: True
    sys.modules["yt_dlp"] = types.SimpleNamespace(YoutubeDL=FakeYoutubeDL)
    FakeYoutubeDL.calls = []
    api = module.BiliAccess()
    with isolated_home() as home:
        cookie = home / "cookies.txt"
        cookie.write_text("# test", encoding="utf-8")
        result = api.formats("BV0000000001", browser="edge", cookie_file=cookie)
        assert result["has_1080p"] is True
        assert result["cookie_source"] == "explicit-file"
        assert captured["options"]["cookiefile"] == str(cookie.resolve())
        assert "cookiesfrombrowser" not in captured["options"]
        assert len(FakeYoutubeDL.calls) == 1
    sys.modules.pop("yt_dlp", None)


def test_browser_defaults_env_and_redaction():
    assert module.default_browsers("win32")[0] == "edge"
    assert module.default_browsers("darwin")[0] == "safari"
    assert module.resolve_browsers(env={}, platform="win32")[0] == "edge"
    assert module.resolve_browsers(env={"DSH_BILIBILI_BROWSER": "off"}) == []
    assert module.resolve_browsers(env={"DSH_BILIBILI_BROWSER": "chrome,firefox"}) == ["chrome", "firefox"]
    assert module.resolve_browsers(browser="edge", env={"DSH_BILIBILI_BROWSER": "off"}) == ["edge"]
    assert module.resolve_browsers(browser=False, env={}) == []
    assert module.parse_browsers(False) == []
    redacted = module.redact_sensitive(
        "Cookie: SESSDATA=TOP_SECRET; bili_jct=ABC\n--cookies C:/private/c.txt "
        "https://x/?SESSDATA=OTHER&access_key=KEY"
    )
    for secret in ("TOP_SECRET", "ABC", "c.txt", "OTHER", "KEY"):
        assert secret not in redacted


def test_formats_default_browser_and_fallback():
    api = module.BiliAccess()

    def behavior(options):
        if "cookiesfrombrowser" in options:
            return RuntimeError("Cookie: SESSDATA=LEAK_ME failed to decrypt")
        return {"formats": [{"height": 720}, {"height": 1080}]}

    with fake_ytdlp(RecordingYoutubeDL), isolated_home() as home:
        RecordingYoutubeDL.reset(lambda options: {"formats": [{"height": 720}, {"height": 1080}]})
        result = api.formats("BV0000000001", env={}, platform="win32")
        first = RecordingYoutubeDL.calls[0]
        assert first["cookiesfrombrowser"] == "edge"
        assert "cookiefile" not in first
        assert result["cookie_source"] == "browser:edge"
        assert result["has_1080p"] is True
        assert result["max_height"] == 1080
        assert result["below_1080p"] is False
        assert "LEAK_ME" not in result

        qr_file = home / "bilibili-cookies.txt"
        qr_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
        RecordingYoutubeDL.reset(behavior)
        result = api.formats("BV0000000001", env={}, platform="win32")
        labels = [
            f"browser:{call['cookiesfrombrowser']}" if "cookiesfrombrowser" in call else "qr-file"
            for call in RecordingYoutubeDL.calls
        ]
        assert labels == ["browser:edge", "browser:chrome", "browser:firefox", "qr-file"]
        assert RecordingYoutubeDL.calls[-1]["cookiefile"] == str(qr_file)
        assert result["cookie_source"] == "qr-file"
        assert result["has_1080p"] is True

        qr_file.unlink()
        RecordingYoutubeDL.reset(behavior)
        try:
            api.formats("BV0000000001", env={}, platform="win32")
        except module.BiliError as exc:
            assert exc.code == "BILIBILI_LOGIN_REQUIRED"
            assert "qr --wait" in exc.hint and "login --wait" in exc.hint
            assert "LEAK_ME" not in str(exc)
            assert "LEAK_ME" not in exc.hint
            assert all("LEAK_ME" not in item["error"] for item in exc.attempts)
            assert len(RecordingYoutubeDL.calls) == 3  # edge, chrome, firefox；无二维码文件可回退
        else:
            raise AssertionError("missing browser and QR cookie must fail")

        RecordingYoutubeDL.reset(lambda options: {"formats": [{"height": 480}, {"height": 720}]})
        result = api.formats("BV0000000001", browser=False, env={}, platform="win32")
        assert "cookiesfrombrowser" not in RecordingYoutubeDL.calls[0]
        assert "cookiefile" not in RecordingYoutubeDL.calls[0]
        assert result["cookie_source"] == "none"
        assert result["max_height"] == 720
        assert result["below_1080p"] is True
        assert result["has_1080p_or_higher"] is False


def test_login_browser_or_qr_flow():
    api = module.BiliAccess()
    secret_error = RuntimeError("yt-dlp: --cookies-from-browser edge failed: Cookie: SESSDATA=LEAK_ME")

    def behavior(options):
        if "cookiesfrombrowser" in options:
            return secret_error
        return {"formats": [{"height": 1080}]}

    with fake_ytdlp(RecordingYoutubeDL), isolated_home() as home:
        RecordingYoutubeDL.reset(behavior)
        status = api.login("BV0000000001", env={}, platform="win32")
        assert status["logged_in"] is False
        assert "qr --wait" in status["hint"]
        assert "LEAK_ME" not in status["browser_error"]

        RecordingYoutubeDL.reset(behavior)
        no_bvid = api.login(None, env={}, platform="win32")
        assert no_bvid["logged_in"] is False
        assert "qr --wait" in no_bvid["hint"]

        qr_image = home / "qr_login.png"
        shown = []

        def fake_qr_create(image_path=None):
            return {"url": "https://example.invalid", "qrcode_key": "key", "image": image_path}

        def fake_qr_wait(key, timeout=180):
            home.mkdir(parents=True, exist_ok=True)
            path = home / "bilibili-cookies.txt"
            path.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
            return {"logged_in": True, "cookie_file": str(path)}

        api.qr_create = fake_qr_create
        api.qr_wait = fake_qr_wait
        RecordingYoutubeDL.reset(behavior)
        result = api.login(
            "BV0000000001", env={}, platform="win32", wait=True,
            image_path=qr_image, on_qr=lambda qr: shown.append(qr["image"]),
        )
        assert shown == [str(qr_image)]
        assert result["logged_in"] is True
        assert result["method"] == "qr"
        assert result["cookie_source"] == "qr-file"
        assert Path(result["cookie_file"]) == home / "bilibili-cookies.txt"
        assert result["formats"]["has_1080p"] is True
        assert "LEAK_ME" not in result.get("browser_error", "")
        assert [("cookiesfrombrowser" in c) for c in RecordingYoutubeDL.calls][-1] is False
        assert RecordingYoutubeDL.calls[-1]["cookiefile"] == str(home / "bilibili-cookies.txt")

        api = module.BiliAccess()
        RecordingYoutubeDL.reset(behavior)
        explicit = home / "explicit.txt"
        explicit.write_text("# test", encoding="utf-8")
        with_cookie = api.login("BV0000000001", cookie_file=explicit, env={}, platform="win32")
        assert with_cookie["logged_in"] is True
        assert with_cookie["method"] == "file"
        assert with_cookie["cookie_source"] == "explicit-file"
        assert len(RecordingYoutubeDL.calls) == 1
        assert "cookiesfrombrowser" not in RecordingYoutubeDL.calls[0]


def test_cli_parser_compat():
    parser = module.build_parser()
    args = parser.parse_args(["qr", "--wait", "--image", "x.png"])
    assert args.command == "qr" and args.wait is True and args.image == "x.png"
    args = parser.parse_args(["qr"])
    assert args.command == "qr" and args.wait is False and args.image is None

    args = parser.parse_args(["formats", "BV1", "--browser", "edge", "--cookie-file", "c.txt"])
    assert args.command == "formats"
    assert args.browser == "edge" and args.cookie_file == "c.txt" and args.no_browser is False
    args = parser.parse_args(["formats", "BV1", "--no-browser"])
    assert args.no_browser is True

    args = parser.parse_args(["login", "--wait"])
    assert args.command == "login" and args.bvid is None and args.wait is True
    args = parser.parse_args(["browser-or-qr", "BV1", "--wait", "--no-browser"])
    assert args.command == "browser-or-qr"
    assert args.bvid == "BV1" and args.wait is True and args.no_browser is True

    args = parser.parse_args(["check", "BV1"])
    assert args.command == "check" and args.bvid == "BV1"
    args = parser.parse_args(["comments", "BV1"])
    assert args.command == "comments" and args.bvid == "BV1"


if __name__ == "__main__":
    test_comment_fallback()
    test_qr_success_and_expiry()
    test_formats_cookie_file()
    test_browser_defaults_env_and_redaction()
    test_formats_default_browser_and_fallback()
    test_login_browser_or_qr_flow()
    test_cli_parser_compat()
    print("bilibili_access tests passed")
