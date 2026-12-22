"""renderdeck — one dashboard for every render queue on every machine."""
__version__ = "0.4.0"

import hashlib
import os
from pathlib import Path


def build() -> str:
    """Version plus a fingerprint of the installed files, so a half-updated machine shows up."""
    if os.environ.get("RENDERDECK_BUILD"):
        return os.environ["RENDERDECK_BUILD"]
    root, h = Path(__file__).resolve().parent.parent, hashlib.sha256()
    for p in sorted([*root.glob("renderdeck/*.py"), *root.glob("watchers/renderdeck-*")]):
        h.update(p.name.encode() + b"\0" + p.read_bytes().replace(b"\r\n", b"\n"))
    return f"{__version__}+{h.hexdigest()[:8]}"


from .model import job, STATES, TERMINAL          # noqa: F401
from .report import report                        # noqa: F401
from .notify import push                          # noqa: F401
from .config import load, save, config_path       # noqa: F401
