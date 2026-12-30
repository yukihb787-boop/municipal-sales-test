#!/usr/bin/env python3
"""Atomic file writes, inter-process file locking, and staging batches.

Uses only the Python standard library so all repository maintenance scripts
can perform safe, crash-resilient updates without leaving half-written JSON
files or stray temporary artifacts behind.
"""
import fcntl
import hashlib
import json
import os
import pathlib
import shutil
import stat
import tempfile

DEFAULT_FILE_MODE = 0o644


def atomic_write_text(path, content, encoding="utf-8", mode=None):
    """Atomically write text to ``path`` via same-directory tmp + fsync + chmod + replace.

    New files get ``DEFAULT_FILE_MODE`` (``0o644``) instead of ``NamedTemporaryFile``'s
    default ``0o600``. Existing files inherit their current permission bits unless
    ``mode`` is explicitly specified.
    """
    target = pathlib.Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    if mode is None:
        try:
            target_mode = stat.S_IMODE(target.stat().st_mode)
        except FileNotFoundError:
            target_mode = DEFAULT_FILE_MODE
    else:
        target_mode = mode
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding=encoding,
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as fh:
            tmp_path = pathlib.Path(fh.name)
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, target_mode)
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass


def atomic_write_json(path, payload, indent=1, ensure_ascii=False, trailing_newline=True, mode=None):
    """Serialize JSON and write atomically."""
    text = json.dumps(payload, ensure_ascii=ensure_ascii, indent=indent)
    if trailing_newline:
        text += "\n"
    atomic_write_text(path, text, encoding="utf-8", mode=mode)


class FileLock:
    """Exclusive inter-process advisory lock stored under the system temp dir."""

    def __init__(self, target_path):
        resolved = str(pathlib.Path(target_path).resolve())
        digest = hashlib.sha256(resolved.encode("utf-8")).hexdigest()[:16]
        self.lock_path = pathlib.Path(tempfile.gettempdir()) / f"publiceye_lock_{digest}.lock"
        self._fh = None

    def __enter__(self):
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        self._fh = open(self.lock_path, "a+", encoding="utf-8")
        fcntl.flock(self._fh.fileno(), fcntl.LOCK_EX)
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._fh is not None:
            try:
                fcntl.flock(self._fh.fileno(), fcntl.LOCK_UN)
            finally:
                self._fh.close()
                self._fh = None


class StagingBatch:
    """Stage multiple file writes in a temp directory, then atomically commit.

    Nothing under ``root`` is modified until ``commit()`` is called. If an
    exception occurs before ``commit()`` or ``commit()`` is never called, the
    staging directory is removed and ``root`` remains untouched.
    """

    def __init__(self, root):
        self.root = pathlib.Path(root)
        self.stage_dir = None
        self._entries = []
        self._entry_map = {}

    def __enter__(self):
        self.stage_dir = pathlib.Path(tempfile.mkdtemp(prefix="publiceye_stage_"))
        return self

    def __exit__(self, exc_type, exc, tb):
        if self.stage_dir is not None:
            shutil.rmtree(self.stage_dir, ignore_errors=True)
            self.stage_dir = None

    def _normalize_rel(self, rel_path):
        rel = pathlib.PurePosixPath(str(rel_path).replace("\\", "/"))
        if rel.is_absolute() or ".." in rel.parts or not rel.parts:
            raise ValueError(f"invalid staging relative path: {rel_path!r}")
        return rel

    def stage_text(self, rel_path, content, encoding="utf-8"):
        if self.stage_dir is None:
            raise RuntimeError("StagingBatch must be used as a context manager")
        rel = self._normalize_rel(rel_path)
        sp = self.stage_dir.joinpath(*rel.parts)
        sp.parent.mkdir(parents=True, exist_ok=True)
        sp.write_text(content, encoding=encoding)
        rel_str = rel.as_posix()
        if rel_str not in self._entry_map:
            self._entries.append((rel_str, sp, encoding))
        self._entry_map[rel_str] = (sp, encoding)
        return sp

    def stage_json(self, rel_path, payload, indent=1, ensure_ascii=False, trailing_newline=True):
        text = json.dumps(payload, ensure_ascii=ensure_ascii, indent=indent)
        if trailing_newline:
            text += "\n"
        return self.stage_text(rel_path, text, encoding="utf-8")

    def staged_path(self, rel_path):
        rel = self._normalize_rel(rel_path).as_posix()
        if rel not in self._entry_map:
            raise KeyError(f"not staged: {rel_path!r}")
        return self._entry_map[rel][0]

    def staged_files(self):
        return [rel_str for rel_str, _, _ in self._entries]

    def commit(self, validate_fn=None):
        """Optionally run ``validate_fn(self)`` then atomically replace each target."""
        if self.stage_dir is None:
            raise RuntimeError("StagingBatch must be used as a context manager")
        if validate_fn is not None:
            validate_fn(self)
        committed = []
        for rel_str, _, _ in self._entries:
            sp, encoding = self._entry_map[rel_str]
            content = sp.read_text(encoding=encoding)
            target = self.root.joinpath(*pathlib.PurePosixPath(rel_str).parts)
            atomic_write_text(target, content, encoding=encoding)
            committed.append(rel_str)
        return committed
