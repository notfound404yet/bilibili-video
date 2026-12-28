"""B站公开信息检查、评论获取、二维码登录和清晰度预检。

读取视频信息时默认先尝试本机浏览器 Cookie（Windows 优先 Edge，通过 yt-dlp
的 cookies-from-browser），失败后回退到二维码登录生成的私有 Cookie 文件，
没有可用 Cookie 时再匿名尝试。仅在用户明确要求登录时创建二维码。凭据只写入
~/.kimi-code/credentials/，绝不写入本 Skill 或课程 vault，也不打印到输出。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import parse_qs, urlparse

import requests

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36"
HOME = Path.home() / ".kimi-code" / "credentials"
PUBLIC = "https://api.bilibili.com"
PASSPORT = "https://passport.bilibili.com"
LOGIN_QR_HINT = "运行 python scripts/bilibili_access.py login --wait（或 qr --wait）扫码登录后重试"
BROWSER_DISABLE_VALUES = {"off", "none", "false", "0", "disabled", "no"}
ENV_BROWSER_KEYS = ("DSH_BILIBILI_BROWSER", "KIMI_BILIBILI_BROWSER", "BILIBILI_BROWSER")

_COOKIE_HEADER = re.compile(r"(?i)(Cookie\s*:\s*)[^\r\n]+")
_COOKIE_ARG = re.compile(r"(--cookies(?:-from-browser)?\s+)(\"[^\"]*\"|'[^']*'|\S+)")
_SENSITIVE_PAIR = re.compile(
    r"(?i)(SESSDATA|bili_jct|DedeUserID__ckMd5|DedeUserID|buvid3|buvid4|access_key|refresh_token|csrf)"
    r"\s*=\s*[^&\s;'\"<>]+"
)


def redact_sensitive(text, max_length=300):
    """清理错误文本中的 Cookie / 凭据，避免泄露到日志、输出或异常里。"""
    if text is None:
        return ""
    value = str(text)
    value = _COOKIE_HEADER.sub(r"\1[REDACTED]", value)
    value = _COOKIE_ARG.sub(lambda m: f"{m.group(1)}[REDACTED]", value)
    value = _SENSITIVE_PAIR.sub(lambda m: f"{m.group(1)}=[REDACTED]", value)
    if max_length and len(value) > max_length:
        value = value[:max_length] + "..."
    return value


class BiliError(RuntimeError):
    def __init__(self, message, code=None, hint=None, attempts=None):
        super().__init__(redact_sensitive(message))
        self.code = code
        self.hint = redact_sensitive(hint) if hint else None
        self.attempts = [
            {"cookie_source": item.get("cookie_source"), "error": redact_sensitive(item.get("error"))}
            for item in (attempts or [])
        ]


def default_browsers(platform=None):
    platform = platform or sys.platform
    if platform.startswith("win"):
        return ["edge", "chrome", "firefox"]
    if platform == "darwin":
        return ["safari", "chrome", "firefox", "edge"]
    return ["chrome", "chromium", "firefox", "edge"]


def parse_browsers(value):
    """解析浏览器选项；off/none/false/0/disabled/no 或空值表示关闭。"""
    if value is None or value is True:
        return None
    if value is False:
        return []
    if isinstance(value, (list, tuple)):
        items = [part.strip() for entry in value for part in str(entry or "").split(",")]
        items = [part for part in items if part]
        if not items or all(part.lower() in BROWSER_DISABLE_VALUES for part in items):
            return []
        return [part for part in items if part.lower() not in BROWSER_DISABLE_VALUES]
    text = str(value).strip()
    if not text:
        return []
    parts = [part.strip() for part in text.split(",") if part.strip()]
    if not parts or all(part.lower() in BROWSER_DISABLE_VALUES for part in parts):
        return []
    return [part for part in parts if part.lower() not in BROWSER_DISABLE_VALUES]


def resolve_browsers(browser=None, env=None, platform=None):
    """显式选项 > 环境变量 > 平台默认；None/True 表示使用默认。"""
    if browser is not None and browser is not True:
        return parse_browsers(browser)
    env = os.environ if env is None else env
    for key in ENV_BROWSER_KEYS:
        value = env.get(key)
        if value is not None and str(value).strip() != "":
            return parse_browsers(value)
    return default_browsers(platform)


def default_cookie_file():
    return HOME / "bilibili-cookies.txt"


class BiliAccess:
    def __init__(self):
        self.session = requests.Session()
        self.session.headers.update({"User-Agent": USER_AGENT, "Referer": "https://www.bilibili.com/"})

    def get(self, url, params=None, attempts=3, allowed_codes=()):
        last = None
        for attempt in range(attempts):
            try:
                response = self.session.get(url, params=params, timeout=25)
                if response.status_code in (408, 429) or response.status_code >= 500:
                    raise BiliError(f"HTTP {response.status_code}")
                response.raise_for_status()
                data = response.json()
                if data.get("code") not in (0, None, *allowed_codes):
                    raise BiliError(f"B站错误 {data.get('code')}: {data.get('message')}")
                return data.get("data") or {}
            except (requests.ConnectionError, requests.Timeout, BiliError) as exc:
                last = exc
                if attempt + 1 >= attempts:
                    break
                time.sleep(2 ** attempt)
        raise BiliError(str(last))

    def view(self, bvid):
        self.session.headers.update({"Referer": f"https://www.bilibili.com/video/{bvid}/"})
        data = self.get(f"{PUBLIC}/x/web-interface/view", {"bvid": bvid})
        if not data.get("aid"):
            raise BiliError("视频信息缺少 aid")
        return data

    def comments(self, bvid):
        view = self.view(bvid)
        try:
            data = self.get(f"{PUBLIC}/x/v2/reply/main", {
                "type": 1, "oid": view["aid"], "mode": 3, "plat": 1,
                "next": 0, "web_location": 1315872,
            }, attempts=1)
        except BiliError as exc:
            if "-352" not in str(exc) and "-400" not in str(exc):
                raise
            data = self.get(f"{PUBLIC}/x/v2/reply", {
                "type": 1, "oid": view["aid"], "sort": 2, "ps": 20, "pn": 1,
            })
        result = []
        for item in data.get("replies") or []:
            content = item.get("content") or {}
            result.append({
                "like": item.get("like", 0),
                "message": content.get("message", ""),
                "replies": [(r.get("content") or {}).get("message", "") for r in item.get("replies") or []],
            })
        return result

    def qr_create(self, image_path=None):
        data = self.get(f"{PASSPORT}/x/passport-login/web/qrcode/generate")
        if not data.get("url") or not data.get("qrcode_key"):
            raise BiliError("二维码接口未返回 url/qrcode_key")
        if image_path:
            try:
                import qrcode
            except ImportError as exc:
                raise BiliError("生成二维码图片需要 qrcode[pil]") from exc
            image_path = Path(image_path).expanduser().resolve()
            image_path.parent.mkdir(parents=True, exist_ok=True)
            qrcode.make(data["url"]).save(image_path)
            data["image"] = str(image_path)
        return data

    def qr_wait(self, qrcode_key, timeout=180):
        deadline = time.time() + timeout
        while time.time() < deadline:
            data = self.get(
                f"{PASSPORT}/x/passport-login/web/qrcode/check",
                {"qrcode_key": qrcode_key}, allowed_codes=(86038, 86090, 86101),
            )
            code = data.get("code")
            if code == 0:
                query = parse_qs(urlparse(data.get("url", "")).query)
                cookies = {k: v[0] for k, v in query.items() if k in {"SESSDATA", "bili_jct", "DedeUserID"}}
                if "SESSDATA" not in cookies:
                    raise BiliError("登录成功但缺少 SESSDATA，未保存任何凭据")
                HOME.mkdir(parents=True, exist_ok=True)
                path = HOME / "bilibili-cookies.txt"
                lines = ["# Netscape HTTP Cookie File"]
                for name, value in cookies.items():
                    lines.append(f".bilibili.com\tTRUE\t/\tTRUE\t0\t{name}\t{value}")
                path.write_text("\n".join(lines) + "\n", encoding="utf-8")
                try:
                    path.chmod(0o600)
                except OSError:
                    pass
                return {"logged_in": True, "cookie_file": str(path)}
            if code == 86090:
                raise BiliError("二维码已失效，请重新生成")
            if code not in (86038, 86101):
                raise BiliError(f"二维码登录失败 code={code}: {data.get('message')}")
            time.sleep(2)
        raise BiliError("二维码等待超时，未登录")

    def _cookie_candidates(self, browser=None, cookie_file=None, *, qr_cookie_file=None, env=None, platform=None):
        """按优先级生成 (来源标签, yt-dlp Cookie 选项) 列表，不读取 Cookie 内容。"""
        if cookie_file:
            cookie_path = Path(cookie_file).expanduser().resolve()
            if not cookie_path.is_file():
                raise BiliError(
                    f"Cookie 文件不存在：{cookie_path}",
                    code="BILIBILI_COOKIE_FILE_MISSING",
                    hint=LOGIN_QR_HINT,
                )
            return [("explicit-file", {"cookiefile": str(cookie_path)})]
        candidates = [
            (f"browser:{name}", {"cookiesfrombrowser": name})
            for name in resolve_browsers(browser, env=env, platform=platform)
        ]
        qr_path = Path(qr_cookie_file).expanduser() if qr_cookie_file else default_cookie_file()
        if qr_path.is_file():
            candidates.append(("qr-file", {"cookiefile": str(qr_path)}))
        if not candidates:
            candidates.append(("none", {}))
        return candidates

    def formats(self, bvid, browser=None, cookie_file=None, *, qr_cookie_file=None, env=None, platform=None):
        if not importlib.util.find_spec("yt_dlp"):
            raise BiliError("清晰度预检需要 yt-dlp")
        from yt_dlp import YoutubeDL
        candidates = self._cookie_candidates(
            browser, cookie_file, qr_cookie_file=qr_cookie_file, env=env, platform=platform,
        )
        attempts = []
        url = f"https://www.bilibili.com/video/{bvid}/?p=1"
        for label, cookie_options in candidates:
            options = {"quiet": True, "skip_download": True, "noplaylist": True, **cookie_options}
            try:
                with YoutubeDL(options) as ydl:
                    info = ydl.extract_info(url, download=False) or {}
            except Exception as exc:
                attempts.append({"cookie_source": label, "error": redact_sensitive(exc)})
                continue
            heights = sorted({
                f.get("height") for f in (info.get("formats") or []) if f.get("height")
            }, reverse=True)
            max_height = heights[0] if heights else None
            return {
                "heights": heights,
                "has_1080p": 1080 in heights,
                "max_height": max_height,
                "has_1080p_or_higher": any(h >= 1080 for h in heights),
                "below_1080p": bool(max_height is not None and max_height < 1080),
                "cookie_source": label,
            }
        last_error = attempts[-1]["error"] if attempts else ""
        tried = ", ".join(label for label, _ in candidates)
        if cookie_file:
            raise BiliError(
                f"Cookie 文件无法读取视频信息（{tried}）：{last_error}",
                code="YTDLP",
                attempts=attempts,
            )
        raise BiliError(
            f"无法读取视频信息，已尝试：{tried}；{last_error}",
            code="BILIBILI_LOGIN_REQUIRED",
            hint=LOGIN_QR_HINT,
            attempts=attempts,
        )

    def login(self, bvid=None, *, browser=None, cookie_file=None, image_path=None, wait=False,
              env=None, platform=None, on_qr=None):
        """浏览器 Cookie 优先；不可用时提示或启动二维码登录，登录后写入私有文件并重试。"""
        if cookie_file:
            formats = None
            if bvid:
                formats = self.formats(bvid, cookie_file=cookie_file, env=env, platform=platform)
            return {
                "logged_in": True,
                "method": "file",
                "cookie_source": "explicit-file",
                "formats": formats,
            }
        browsers = resolve_browsers(browser, env=env, platform=platform)
        browser_error = None
        if bvid and browsers:
            try:
                formats = self.formats(bvid, browser=browser, env=env, platform=platform)
                source = formats["cookie_source"]
                return {
                    "logged_in": True,
                    "method": "qr" if source == "qr-file" else "browser",
                    "cookie_source": source,
                    "formats": formats,
                }
            except BiliError as exc:
                browser_error = redact_sensitive(exc)
        hint = LOGIN_QR_HINT
        if not bvid:
            hint = "指定 bvid 可先检测浏览器 Cookie：python scripts/bilibili_access.py login BV...；" + LOGIN_QR_HINT
        if not wait:
            return {
                "logged_in": False,
                "method": None,
                "browser_available": False,
                "qr_started": False,
                "hint": hint,
                "browser_error": browser_error,
            }
        qr = self.qr_create(str(image_path) if image_path else str(HOME / "qr_login.png"))
        if on_qr:
            on_qr(qr)
        qr_result = self.qr_wait(qr["qrcode_key"])
        path = qr_result.get("cookie_file") or str(default_cookie_file())
        retry = None
        if bvid:
            try:
                retry = self.formats(bvid, cookie_file=path, env=env, platform=platform)
            except BiliError as exc:
                raise BiliError(
                    f"扫码登录成功但读取视频信息仍失败：{exc}",
                    code="YTDLP",
                    attempts=getattr(exc, "attempts", None),
                ) from exc
        result = {
            "logged_in": True,
            "method": "qr",
            "cookie_source": "qr-file",
            "cookie_file": path,
            "formats": retry,
        }
        if qr.get("image"):
            result["image"] = qr["image"]
        if browser_error:
            result["browser_error"] = browser_error
        return result


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("check")
    p.add_argument("bvid")
    p = sub.add_parser("comments")
    p.add_argument("bvid")
    p = sub.add_parser("qr")
    p.add_argument("--image", default=None, help="二维码图片路径，默认 ~/.kimi-code/credentials/qr_login.png")
    p.add_argument("--wait", action="store_true")
    p = sub.add_parser("formats")
    p.add_argument("bvid")
    p.add_argument("--browser", help="edge/chrome/firefox（可用逗号分隔多个，默认按平台顺序逐个尝试）")
    p.add_argument("--no-browser", action="store_true", help="不尝试浏览器 Cookie")
    p.add_argument("--cookie-file", help="二维码登录后生成的私有 cookie 文件路径（显式指定时优先使用）")
    p = sub.add_parser("login", aliases=["browser-or-qr"],
                       help="浏览器 Cookie 优先，失败或指定 --wait 时走二维码登录")
    p.add_argument("bvid", nargs="?", help="可选：用于检测浏览器 Cookie 是否可用的视频 BV 号")
    p.add_argument("--image", default=None, help="二维码图片路径，默认 ~/.kimi-code/credentials/qr_login.png")
    p.add_argument("--wait", action="store_true", help="浏览器不可用时生成二维码并等待扫码")
    p.add_argument("--browser", help="edge/chrome/firefox（可用逗号分隔多个，默认按平台顺序逐个尝试）")
    p.add_argument("--no-browser", action="store_true", help="不尝试浏览器 Cookie")
    p.add_argument("--cookie-file", help="显式指定 cookie 文件时优先使用")
    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    api = BiliAccess()
    try:
        if args.command == "check":
            view = api.view(args.bvid)
            comments = api.comments(args.bvid)
            print(json.dumps({"title": view["title"], "public_comments": len(comments), "public_access": True}, ensure_ascii=False))
        elif args.command == "comments":
            print(json.dumps(api.comments(args.bvid), ensure_ascii=False, indent=2))
        elif args.command == "qr":
            qr = api.qr_create(args.image or str(HOME / "qr_login.png"))
            print(f"二维码已生成：{qr['image']}")
            if args.wait:
                print(json.dumps(api.qr_wait(qr["qrcode_key"]), ensure_ascii=False))
            else:
                print("请用B站App扫码；需要脚本轮询登录结果时加 --wait。")
        elif args.command == "formats":
            browser = False if args.no_browser else args.browser
            print(json.dumps(api.formats(args.bvid, browser, args.cookie_file), ensure_ascii=False))
        elif args.command in ("login", "browser-or-qr"):
            browser = False if args.no_browser else args.browser
            result = api.login(
                args.bvid, browser=browser, cookie_file=args.cookie_file,
                image_path=args.image or None, wait=args.wait,
                on_qr=lambda qr: print(f"二维码已生成：{qr.get('image')}", flush=True),
            )
            if args.wait and "image" in result:
                result = {k: v for k, v in result.items() if k != "image"}
            print(json.dumps(result, ensure_ascii=False))
    except BiliError as exc:
        lines = [f"ERROR: {redact_sensitive(exc)}"]
        if getattr(exc, "code", None):
            lines.append(f"CODE: {exc.code}")
        if getattr(exc, "hint", None):
            lines.append(f"HINT: {exc.hint}")
        parser.exit(2, "\n".join(lines) + "\n")
    except Exception as exc:
        parser.exit(3, f"ERROR: {type(exc).__name__}: {redact_sensitive(exc)}\n")


if __name__ == "__main__":
    main()
