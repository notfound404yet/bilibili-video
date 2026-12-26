"""下载完整 FFmpeg 到项目 tools/ffmpeg，不依赖 GitHub Releases。"""
from pathlib import Path
import io
import zipfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"

with urlopen(URL, timeout=180) as response:
    archive = zipfile.ZipFile(io.BytesIO(response.read()))
required = ("ffmpeg.exe", "ffprobe.exe")
found = set()
for info in archive.infolist():
    name = info.filename.replace("\\", "/")
    base = name.rsplit("/", 1)[-1]
    if base not in required:
        continue
    target = ROOT / "tools" / "ffmpeg" / "bin" / base
    target.parent.mkdir(parents=True, exist_ok=True)
    with archive.open(info) as source, target.open("wb") as output:
        while chunk := source.read(4 * 1024 * 1024):
            output.write(chunk)
    found.add(base)
    print(f"已安装 {target}")
if found != set(required):
    raise RuntimeError(f"压缩包中缺少必要程序：{required - found}")
