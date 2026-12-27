"""Comparable path and open-file identity on POSIX and native Windows.

On Windows Python's path stat uses Win32 file information, while fd stat can
return different device/file IDs and timestamps from the CRT. Compare the
same Win32 handle API on both sides instead of comparing those two structures.
Never use this identity as a substitute for hashing file contents.
"""
import os
from .project import safe_path


def stamp(info):
    return info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns


if os.name=='nt':
    import ctypes
    import msvcrt
    from ctypes import wintypes as w

    class Info(ctypes.Structure):
        _fields_=[('attributes',w.DWORD),('created',w.FILETIME),('accessed',w.FILETIME),
                  ('written',w.FILETIME),('volume',w.DWORD),('size_hi',w.DWORD),
                  ('size_lo',w.DWORD),('links',w.DWORD),('id_hi',w.DWORD),('id_lo',w.DWORD)]

    class BasicInfo(ctypes.Structure):
        _fields_=[('creation',ctypes.c_longlong),('access',ctypes.c_longlong),
                  ('write',ctypes.c_longlong),('change',ctypes.c_longlong),('attributes',w.DWORD)]

    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    get_info=kernel.GetFileInformationByHandle
    get_info.argtypes=[w.HANDLE,ctypes.POINTER(Info)];get_info.restype=w.BOOL
    get_ex=kernel.GetFileInformationByHandleEx
    get_ex.argtypes=[w.HANDLE,ctypes.c_int,ctypes.c_void_p,w.DWORD];get_ex.restype=w.BOOL

    def handle_stamp(fd):
        h=msvcrt.get_osfhandle(fd);info=Info();basic=BasicInfo()
        if not get_info(h,ctypes.byref(info)) or not get_ex(h,0,ctypes.byref(basic),ctypes.sizeof(basic)):
            raise ctypes.WinError(ctypes.get_last_error())
        # FileBasicInfo: write/change time from the same native API on each
        # handle. Reject a reparse point, alternate hard link or missing ID.
        ident=(info.id_hi<<32)|info.id_lo
        if not ident or info.links!=1 or info.attributes&0x410:
            raise OSError('unsupported file identity')
        return info.volume,ident,(info.size_hi<<32)|info.size_lo,basic.write*100,basic.change*100

    def path_stamp(path):
        p=safe_path(path)
        with p.open('rb') as f:result=handle_stamp(f.fileno())
        safe_path(p)
        return result
else:
    def handle_stamp(fd):return stamp(os.fstat(fd))
    def path_stamp(path):return stamp(safe_path(path).stat())
