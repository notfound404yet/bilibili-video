"""B站公开信息检查、评论获取、二维码登录和清晰度预检。

仅在用户明确要求登录时创建二维码或读取浏览器 Cookie。凭据默认只写入
~/.kimi-code/credentials/，绝不写入本 Skill 或课程 vault。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import time
from urllib.parse import parse_qs, urlparse

import requests

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36"
HOME = Path.home() / ".kimi-code" / "credentials"
PUBLIC = "https://api.bilibili.com"
PASSPORT = "https://passport.bilibili.com"


class BiliError(RuntimeError):
    pass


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

    def formats(self, bvid, browser=None, cookie_file=None):
        if not importlib.util.find_spec("yt_dlp"):
            raise BiliError("清晰度预检需要 yt-dlp")
        from yt_dlp import YoutubeDL
        options = {"quiet": True, "skip_download": True, "noplaylist": True}
        if cookie_file:
            cookie_path = Path(cookie_file).expanduser().resolve()
            if not cookie_path.is_file():
                raise BiliError(f"Cookie 文件不存在：{cookie_path}")
            options["cookiefile"] = str(cookie_path)
        elif browser:
            options["cookiesfrombrowser"] = browser
        with YoutubeDL(options) as ydl:
            info = ydl.extract_info(f"https://www.bilibili.com/video/{bvid}/?p=1", download=False)
        heights = sorted({f.get("height") for f in info.get("formats", []) if f.get("height")}, reverse=True)
        return {"heights": heights, "has_1080p": 1080 in heights}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("check")
    p.add_argument("bvid")
    p = sub.add_parser("comments")
    p.add_argument("bvid")
    p = sub.add_parser("qr")
    p.add_argument("--image", default=str(HOME / "qr_login.png"))
    p.add_argument("--wait", action="store_true")
    p = sub.add_parser("formats")
    p.add_argument("bvid")
    p.add_argument("--browser", help="edge/chrome/firefox，仅在用户授权后使用")
    p.add_argument("--cookie-file", help="二维码登录后生成的私有 cookie 文件路径")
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
            qr = api.qr_create(args.image)
            print(f"二维码已生成：{qr['image']}")
            if args.wait:
                print(json.dumps(api.qr_wait(qr["qrcode_key"]), ensure_ascii=False))
            else:
                print("请用B站App扫码；需要脚本轮询登录结果时加 --wait。")
        elif args.command == "formats":
            print(json.dumps(api.formats(args.bvid, args.browser, args.cookie_file), ensure_ascii=False))
    except BiliError as exc:
        parser.exit(2, f"ERROR: {exc}\n")
    except Exception as exc:
        parser.exit(3, f"ERROR: {type(exc).__name__}: {exc}\n")


if __name__ == "__main__":
    main()
