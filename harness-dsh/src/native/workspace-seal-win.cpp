// Read-only Windows NTFS metadata seal. No external runtime or libraries beyond Win32.
// The caller supplies Git-selected, sorted, NUL-terminated UTF-8 repo-relative paths.
// Every existing path is opened and checked, not trusted from directory-entry metadata.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define _WIN32_WINNT 0x0602
#include <windows.h>
#include <winternl.h>
#include <cstddef>
#include <io.h>
#include <fcntl.h>
#include <array>
#include <atomic>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <iterator>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

struct Handle {
  HANDLE value;
  explicit Handle(HANDLE h):value(h){}
  ~Handle(){if(value!=INVALID_HANDLE_VALUE)CloseHandle(value);}
  Handle(const Handle&)=delete;
  Handle& operator=(const Handle&)=delete;
};
using Record=std::array<std::uint64_t,8>;
static_assert(sizeof(Record)==64);

static std::wstring utf8(const std::string& s){
  if(s.empty()||s.size()>32767*4)throw std::runtime_error("invalid path length");
  int n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,s.data(),static_cast<int>(s.size()),nullptr,0);
  if(n<=0)throw std::runtime_error("invalid UTF-8 path");
  std::wstring result(n,L'\0');
  if(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,s.data(),static_cast<int>(s.size()),result.data(),n)!=n)
    throw std::runtime_error("invalid UTF-8 path");
  return result;
}
static std::wstring extended(std::wstring s){
  std::replace(s.begin(),s.end(),L'/',L'\\');
  if(s.rfind(L"\\\\?\\",0)==0)return s;
  if(s.rfind(L"\\\\",0)==0)return L"\\\\?\\UNC\\"+s.substr(2);
  if(s.size()<3||s[1]!=L':'||s[2]!=L'\\')throw std::runtime_error("root must be absolute");
  return L"\\\\?\\"+s;
}
static std::wstring child(const std::wstring& root,const std::string& path){
  auto p=utf8(path);
  size_t start=0;
  for(size_t i=0;i<=p.size();++i){
    if(i<p.size()&&p[i]!=L'/')continue;
    auto part=p.substr(start,i-start);
    if(part.empty()||part==L"."||part==L".."||part.back()==L'.'||part.back()==L' '||
       part.find_first_of(L"\\:*?\"<>|")!=std::wstring::npos)
      throw std::runtime_error("unsafe or noncanonical path");
    start=i+1;
  }
  std::replace(p.begin(),p.end(),L'/',L'\\');
  return root+(root.back()==L'\\'?L"":L"\\")+p;
}
static void fail(const char* what,DWORD e){
  throw std::runtime_error(std::string(what)+" (Win32 "+std::to_string(e)+")");
}
static Handle openPath(const std::wstring& path){
  return Handle(CreateFileW(path.c_str(),FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,nullptr,OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,nullptr));
}
// NtQueryInformationFile(FileAllInformation) combines basic, size, identity
// and normalized NTFS name information in one request. The legacy path remains
// available for differential testing. FILE_NAME_INFORMATION may be opened-name
// based, so it is NOT used as a substitute for GetFinalPathNameByHandleW.
struct DshBasic { LARGE_INTEGER creation,access,write,change; ULONG attributes; };
struct DshStandard { LARGE_INTEGER allocation,end; ULONG links; BOOLEAN deletion,directory; };
struct DshAll {
  DshBasic basic; DshStandard standard; LARGE_INTEGER index;
  ULONG ea,access; LARGE_INTEGER position; ULONG mode,alignment,nameLength; WCHAR name[1];
};
static_assert(offsetof(DshAll,index)==64);
static_assert(offsetof(DshAll,nameLength)==96);
using QueryFile=NTSTATUS (NTAPI*)(HANDLE,PIO_STATUS_BLOCK,PVOID,ULONG,FILE_INFORMATION_CLASS);
static QueryFile queryFile=nullptr;
static DWORD rootVolume=0;
static bool combined=false;
static Record inspect(const std::wstring& expected){
  auto h=openPath(expected);
  if(h.value==INVALID_HANDLE_VALUE){
    DWORD e=GetLastError();
    if(e==ERROR_FILE_NOT_FOUND||e==ERROR_PATH_NOT_FOUND)return {};
    fail("open file",e);
  }
  if(GetFileType(h.value)!=FILE_TYPE_DISK)throw std::runtime_error("not a disk file");
  Record result{};
  if(combined){
    // Large enough for the fixed part and maximum supported NTFS name.
    alignas(8) std::array<unsigned char, 65536+128> buffer;
    IO_STATUS_BLOCK ios{};
    const auto status=queryFile(h.value,&ios,buffer.data(),static_cast<ULONG>(buffer.size()),
      static_cast<FILE_INFORMATION_CLASS>(18));
    if(status<0||ios.Information<offsetof(DshAll,name))throw std::runtime_error("combined file information failed");
    const auto& a=*reinterpret_cast<const DshAll*>(buffer.data());
    if(a.standard.directory||a.standard.deletion||a.basic.attributes&
      (FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_DEVICE))
      throw std::runtime_error("not a regular in-tree file");
    if(!a.index.QuadPart)throw std::runtime_error("missing NTFS file identity");
    result={1,rootVolume,std::uint64_t(a.index.QuadPart),a.basic.attributes,
      std::uint64_t(a.standard.end.QuadPart),std::uint64_t(a.basic.creation.QuadPart),
      std::uint64_t(a.basic.write.QuadPart),std::uint64_t(a.basic.change.QuadPart)};
  }else{
    FILE_BASIC_INFO basic{};
    if(!GetFileInformationByHandleEx(h.value,FileBasicInfo,&basic,sizeof(basic)))fail("file basic info",GetLastError());
    if(basic.FileAttributes&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_DEVICE))
      throw std::runtime_error("not a regular in-tree file");
    BY_HANDLE_FILE_INFORMATION info{};
    if(!GetFileInformationByHandle(h.value,&info))fail("file identity",GetLastError());
    if(info.dwFileAttributes!=basic.FileAttributes)throw std::runtime_error("file attributes changed during scan");
    const auto id=(std::uint64_t(info.nFileIndexHigh)<<32)|info.nFileIndexLow;
    if(!id)throw std::runtime_error("missing NTFS file identity");
    result={1,info.dwVolumeSerialNumber,id,basic.FileAttributes,
      (std::uint64_t(info.nFileSizeHigh)<<32)|info.nFileSizeLow,
      std::uint64_t(basic.CreationTime.QuadPart),std::uint64_t(basic.LastWriteTime.QuadPart),
      std::uint64_t(basic.ChangeTime.QuadPart)};
  }
  // Resolve the same open handle, not a second path lookup; detect reparse
  // ancestors, alias names and case differences, including short DOS names.
  std::array<wchar_t,1024> local{};
  DWORD n=GetFinalPathNameByHandleW(h.value,local.data(),static_cast<DWORD>(local.size()),FILE_NAME_NORMALIZED|VOLUME_NAME_DOS);
  if(!n)fail("final path",GetLastError());
  if(n>=local.size()){
    std::wstring full(n,L'\0');
    DWORD got=GetFinalPathNameByHandleW(h.value,full.data(),n,FILE_NAME_NORMALIZED|VOLUME_NAME_DOS);
    if(!got||got>=n)fail("final path length",GetLastError());
    full.resize(got);
    if(full!=expected)throw std::runtime_error("not a regular in-tree file");
  }else if(std::wstring_view(local.data(),n)!=expected)throw std::runtime_error("not a regular in-tree file");
  return result;
}
int wmain(int argc,wchar_t** argv){
  try{
    if(argc<2||argc>3)throw std::runtime_error("expected workspace root");
    combined=argc==3&&std::wstring_view(argv[2])==L"combined";
    if(argc==3&&!combined)throw std::runtime_error("unknown mode");
    if(combined){
      queryFile=reinterpret_cast<QueryFile>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"NtQueryInformationFile"));
      if(!queryFile)throw std::runtime_error("combined file information unavailable");
    }
    auto root=extended(argv[1]);
    auto dir=openPath(root);
    if(dir.value==INVALID_HANDLE_VALUE)fail("open root",GetLastError());
    wchar_t fs[64]{};
    if(!GetVolumeInformationByHandleW(dir.value,nullptr,0,nullptr,nullptr,nullptr,fs,64))
      fail("volume information",GetLastError());
    if(_wcsicmp(fs,L"NTFS")!=0)return 3; // explicit unsupported filesystem only
    BY_HANDLE_FILE_INFORMATION rootInfo{};
    if(!GetFileInformationByHandle(dir.value,&rootInfo))fail("root identity",GetLastError());
    rootVolume=rootInfo.dwVolumeSerialNumber;
    FILE_BASIC_INFO basic{};
    if(!GetFileInformationByHandleEx(dir.value,FileBasicInfo,&basic,sizeof(basic)))fail("root attributes",GetLastError());
    if(!(basic.FileAttributes&FILE_ATTRIBUTE_DIRECTORY)||(basic.FileAttributes&FILE_ATTRIBUTE_REPARSE_POINT))
      throw std::runtime_error("invalid workspace root");
    _setmode(_fileno(stdin),_O_BINARY);
    _setmode(_fileno(stdout),_O_BINARY);
    std::string input;
    std::array<char,65536> block{};
    while(auto n=std::fread(block.data(),1,block.size(),stdin)){
      input.append(block.data(),n);
      if(input.size()>64*1024*1024)throw std::runtime_error("input limit exceeded");
    }
    if(std::ferror(stdin))throw std::runtime_error("input read failed");
    std::vector<std::string> paths;
    for(size_t start=0;start<input.size();){
      auto end=input.find('\0',start);
      if(end==std::string::npos||end==start)throw std::runtime_error("invalid path framing");
      paths.emplace_back(input.substr(start,end-start));
      if(paths.size()>1000000)throw std::runtime_error("path limit exceeded");
      start=end+1;
    }
    std::vector<Record> records(paths.size());
    std::atomic<size_t> next{0};
    std::atomic<bool> stop{false};
    std::mutex mutex;
    std::string error;
    auto worker=[&]{
      while(!stop.load(std::memory_order_relaxed)){
        auto first=next.fetch_add(32,std::memory_order_relaxed);
        if(first>=paths.size())return;
        auto last=std::min(first+32,paths.size());
        for(auto i=first;i<last&&!stop.load(std::memory_order_relaxed);++i){
          try{records[i]=inspect(child(root,paths[i]));}
          catch(const std::exception& e){
            std::lock_guard<std::mutex> guard(mutex);
            if(error.empty())error=std::string(e.what())+": "+paths[i];
            stop.store(true,std::memory_order_relaxed);
          }
        }
      }
    };
    unsigned count=std::min(16u,std::max(1u,std::thread::hardware_concurrency()));
    if(paths.size()<256)count=1;
    std::vector<std::thread> threads;
    try{for(unsigned i=1;i<count;++i)threads.emplace_back(worker);}
    catch(...){stop.store(true);for(auto& t:threads)t.join();throw;}
    worker();
    for(auto& t:threads)t.join();
    if(!error.empty())throw std::runtime_error(error);
    if(std::fwrite(records.data(),sizeof(Record),records.size(),stdout)!=records.size()||std::fflush(stdout))
      throw std::runtime_error("output write failed");
    return 0;
  }catch(const std::exception& e){
    std::fprintf(stderr,"%s\n",e.what());
    return 2;
  }
}
