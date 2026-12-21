"""为只读挂载的 Docker Host 创建独立投递身份，不覆盖已有配置。"""

import argparse
import json
import os
import secrets
from pathlib import Path


def pair(directory: Path, port: int) -> None:
    if not 1 <= port <= 65535:
        raise ValueError("端口超出范围")
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if directory.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError("凭据目录必须由当前用户独占")
    path = directory / f"{port}.delivery"
    if path.with_suffix(".json").exists():
        raise FileExistsError("该端口已配对本机 Host，请使用其他端口")
    temporary = path.with_suffix("." + secrets.token_hex(12))
    with os.fdopen(os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
        json.dump({"host": secrets.token_hex(16), "token": secrets.token_hex(32)}, stream)
    try:
        os.link(temporary, path)
    finally:
        temporary.unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", type=int)
    pair(Path.home() / ".timoa-desktop", parser.parse_args().port)
