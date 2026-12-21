"""进程终止时由操作系统释放独占锁。"""
import os
from pathlib import Path


class Owner:
    def __init__(self, directory: Path):
        self.path = directory.resolve() / ".host.lock"
        self.file = None

    def acquire(self):
        stream = self.path.open("a+b")
        try:
            if os.name == "nt":
                import msvcrt

                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            stream.close()
            raise RuntimeError("无法独占数据目录，请检查是否已有 Host 或 CLI 在运行") from exc
        self.file = stream

    def release(self):
        if self.file:
            self.file.close()
            self.file = None
