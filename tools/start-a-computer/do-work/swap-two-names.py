"""swap-two-names.py A B: A and B trade names in one step, so neither name is ever missing (two folders, or a folder and a file).

macOS: renamex_np(A, B, RENAME_SWAP); Linux: renameat2(AT_FDCWD, A, AT_FDCWD, B, RENAME_EXCHANGE). Both are one call of the
file system, so a reader of either name sees the one before or the one after, never nothing. Exits 1 with the system's words
when the system refuses (the two are on different volumes, one is missing, or the system has no such call).
"""
import ctypes
import ctypes.util
import os
import sys

first, second = (os.fsencode(path) for path in sys.argv[1:3])
libc = ctypes.CDLL(ctypes.util.find_library("c") or None, use_errno=True)
if sys.platform == "darwin":
    RENAME_SWAP = 0x2
    libc.renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    result = libc.renamex_np(first, second, RENAME_SWAP)
elif sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
    AT_FDCWD, RENAME_EXCHANGE = -100, 0x2
    libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    result = libc.renameat2(AT_FDCWD, first, AT_FDCWD, second, RENAME_EXCHANGE)
else:
    sys.exit("swap-two-names: this system has no call that trades two names in one step")
if result != 0:
    sys.exit(f"swap-two-names: {os.strerror(ctypes.get_errno())}")
