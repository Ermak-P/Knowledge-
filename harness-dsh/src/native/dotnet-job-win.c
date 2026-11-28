/* x64 Windows job supervisor. No CRT or additional runtime dependencies.
 * Launched by the native DSH shell, so children retain its token, sandbox
 * and outer job. The inner job never uses breakaway. A process is created
 * suspended inside the job via a creation attribute, then resumed. The host's cancellation
 * marker is checked before launch and while the process runs.
 * ABI declarations below match the Windows SDK x64 structures.
 */
typedef unsigned short W;
typedef unsigned long D;
typedef long B;
typedef unsigned long long U;
typedef long long I;
typedef void *H;
#define API __declspec(dllimport)
#define NIL ((void*)0)
#define BAD ((H)(I)-1)
#define INFINITE 0xffffffffUL
#define WAIT_OBJECT_0 0UL
#define WAIT_TIMEOUT 258UL
#define WAIT_FAILED 0xffffffffUL
#define CANCEL_EXIT 124UL
#define INFRA_EXIT 125UL
#define CREATE_SUSPENDED 4UL
#define EXTENDED_STARTUPINFO_PRESENT 0x80000UL
#define PROC_THREAD_ATTRIBUTE_JOB_LIST 0x2000dULL
#define PROC_THREAD_ATTRIBUTE_HANDLE_LIST 0x20002ULL
#define DUPLICATE_SAME_ACCESS 2UL
#define GENERIC_READ 0x80000000UL
#define OPEN_EXISTING 3UL
#define KILL_ON_JOB_CLOSE 0x2000UL
#define SYNCHRONIZE 0x100000UL
#define STARTF_USESTDHANDLES 0x100UL
#define GENERIC_WRITE 0x40000000UL
#define CREATE_NEW 1UL
#define FILE_ATTRIBUTE_NORMAL 0x80UL
#define FILE_NOT_FOUND 2UL

typedef struct { D cb; W *reserved,*desktop,*title; D x,y,xsize,ysize,xchars,ychars,fill,flags; unsigned short show,reserved2; unsigned char *reserved3; H input,output,error; } START;
typedef struct { START info; void *attributes; } STARTEX;
typedef struct { H process,thread; D pid,tid; } PROCESS;
typedef struct { I processTime,jobTime; D flags; U minWorking,maxWorking; D activeLimit; U affinity; D priority,scheduling; } LIMIT;
typedef struct { U readOps,writeOps,otherOps,readBytes,writeBytes,otherBytes; } IO;
typedef struct { LIMIT basic; IO io; U processMem,jobMem,peakProcess,peakJob; } EXTENDED;
typedef struct { I user,kernel,periodUser,periodKernel; D pageFaults,total,active,terminated; } ACCOUNT;
_Static_assert(sizeof(void*)==8 && sizeof(D)==4 && sizeof(W)==2,"Windows x64 ABI");
_Static_assert(sizeof(START)==104 && sizeof(STARTEX)==112 && sizeof(PROCESS)==24 && sizeof(LIMIT)==64 && sizeof(EXTENDED)==144 && sizeof(ACCOUNT)==48,"Windows SDK structure sizes");
API W *GetCommandLineW(void);
API W **CommandLineToArgvW(const W*,int*);
API H CreateJobObjectW(void*,const W*);
API B SetInformationJobObject(H,int,void*,D);
API B QueryInformationJobObject(H,int,void*,D,D*);
API B InitializeProcThreadAttributeList(void*,D,D,U*);
API B UpdateProcThreadAttribute(void*,D,U,void*,U,void*,U*);
API void DeleteProcThreadAttributeList(void*);
API B TerminateJobObject(H,D);
API B CreateProcessW(const W*,W*,void*,void*,B,D,void*,const W*,START*,PROCESS*);
API D ResumeThread(H);
API D WaitForSingleObject(H,D);
API B GetExitCodeProcess(H,D*);
API H OpenProcess(D,B,D);
API H GetStdHandle(D);
API H GetCurrentProcess(void);
API B DuplicateHandle(H,H,H,H*,D,B,D);
API D GetFileAttributesW(const W*);
API D GetLastError(void);
API H CreateFileW(const W*,D,D,void*,D,D,H);
API B WriteFile(H,const void*,D,D*,void*);
API B CloseHandle(H);
API void Sleep(D);
API __declspec(noreturn) void ExitProcess(D);

static W armed[32768],cancel[32768],done[32768],command[32768];
static STARTEX startup;
static union { U alignment; unsigned char bytes[16384]; } attributeBuffer;
static PROCESS child;
static EXTENDED limits;
static ACCOUNT accounting;
static H job,parent,streams[3];
static unsigned int pos;
static int armed_ok;

static int append(W c){if(pos>=32766)return 0;command[pos++]=c;return 1;}
static int arg(const W *s){
    if(!append('"'))return 0;
    while(*s){
        unsigned int slashes=0;
        while(*s=='\\'){++slashes;++s;}
        if(*s=='"'||!*s){
            for(unsigned int i=0;i<slashes*2;i++)if(!append('\\'))return 0;
            if(*s=='"'&&!append('\\'))return 0;
        }else for(unsigned int i=0;i<slashes;i++)if(!append('\\'))return 0;
        if(*s&&!append(*s++))return 0;
    }
    return append('"');
}
static int path(W *out,const W *dir,const W *name){
    unsigned int i=0;
    while(*dir){if(i>=32700)return 0;out[i++]=*dir++;}
    if(!i)return 0;
    if(out[i-1]!='\\'&&out[i-1]!='/')out[i++]='\\';
    while(*name)out[i++]=*name++;
    out[i]=0;return 1;
}
static D pid(const W *s){U n=0;if(!*s)return 0;while(*s){if(*s<'0'||*s>'9')return 0;n=n*10+*s++-'0';if(n>0xffffffffULL)return 0;}return (D)n;}
static int mark(const W *p,char code){
    D wrote=0;H f=CreateFileW(p,GENERIC_WRITE,7,NIL,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,NIL);
    if(f==BAD)return 0;
    B ok=WriteFile(f,&code,1,&wrote,NIL);CloseHandle(f);return ok&&wrote==1;
}
static void note(const char *s){D n=0,w=0;while(s[n])n++;WriteFile(GetStdHandle((D)-12),s,n,&w,NIL);}
/* A missing cancellation marker is the only condition that allows work.
 * A dead/unobservable parent or inaccessible marker stops the job. */
static int stopping(void){
    if(WaitForSingleObject(parent,0)!=WAIT_TIMEOUT)return 1;
    if(GetFileAttributesW(cancel)!=0xffffffffUL)return 1;
    return GetLastError()!=FILE_NOT_FOUND;
}
static int drain(int force){
    if(force)TerminateJobObject(job,CANCEL_EXIT);
    for(unsigned int i=0;i<=500;i++){
        if(!QueryInformationJobObject(job,1,&accounting,sizeof(accounting),NIL))return 0;
        if(accounting.active==0)return 1;
        if(!force){TerminateJobObject(job,CANCEL_EXIT);force=1;}
        Sleep(20);
    }
    return 0;
}
static __declspec(noreturn) void finish(char code,D exitCode,int proven){
    for(int i=0;i<3;i++)if(streams[i])CloseHandle(streams[i]);
    if(child.thread)CloseHandle(child.thread);
    if(child.process)CloseHandle(child.process);
    if(job)CloseHandle(job); /* kill-on-close even if observation failed */
    if(parent)CloseHandle(parent);
    if(armed_ok&&proven&&!mark(done,code)){
        note("DSH job: completion marker could not be written\n");exitCode=INFRA_EXIT;
    }
    ExitProcess(exitCode);
}
static __declspec(noreturn) void error(const char *s,int proven){note(s);finish('E',INFRA_EXIT,proven);}
void entry(void){
    int argc=0;W **argv=CommandLineToArgvW(GetCommandLineW(),&argc);
    if(!argv||argc<5||!path(armed,argv[1],L"armed")||!path(cancel,argv[1],L"cancel")||!path(done,argv[1],L"done"))error("DSH job: invalid arguments\n",1);
    /* Arm before checking cancellation. Without this marker no child can start. */
    if(!mark(armed,'A'))error("DSH job: could not arm cancellation protocol\n",1);
    armed_ok=1;
    D parentPid=pid(argv[2]);parent=parentPid?OpenProcess(SYNCHRONIZE,0,parentPid):NIL;
    if(!parent)error("DSH job: could not observe shell parent\n",1);
    if(stopping())finish('C',CANCEL_EXIT,1);
    for(int i=3;i<argc;i++){if(i>3&&!append(' '))error("DSH job: command too long\n",1);if(!arg(argv[i]))error("DSH job: command too long\n",1);}
    command[pos]=0;
    job=CreateJobObjectW(NIL,NIL);if(!job)error("DSH job: CreateJobObject failed\n",1);
    limits.basic.flags=KILL_ON_JOB_CLOSE;
    if(!SetInformationJobObject(job,9,&limits,sizeof(limits)))error("DSH job: kill-on-close setup failed\n",1);
    /* JOB_LIST attaches the child atomically during creation, even if the
     * supervisor dies between CreateProcess and ResumeThread. Windows 10+.
     * No CREATE_BREAKAWAY_FROM_JOB: the outer sandbox job is preserved. */
    /* Explicit, inheritable copies of just the three standard handles. */
    H self=GetCurrentProcess();
    for(int i=0;i<3;i++){
        H h=GetStdHandle((D)(-10-i));int useNull=i==0&&(!h||h==BAD);
        if(useNull)h=CreateFileW(L"NUL",GENERIC_READ,7,NIL,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,NIL);
        B copied=h&&h!=BAD&&DuplicateHandle(self,h,self,&streams[i],0,1,DUPLICATE_SAME_ACCESS);
        if(useNull&&h!=BAD)CloseHandle(h);
        if(!copied)error("DSH job: standard handle duplication failed\n",1);
    }
    U bytes=0;InitializeProcThreadAttributeList(NIL,2,0,&bytes);
    if(!bytes||bytes>sizeof(attributeBuffer.bytes)||!InitializeProcThreadAttributeList(attributeBuffer.bytes,2,0,&bytes))error("DSH job: attribute initialization failed\n",1);
    startup.attributes=attributeBuffer.bytes;
    if(!UpdateProcThreadAttribute(startup.attributes,0,PROC_THREAD_ATTRIBUTE_JOB_LIST,&job,sizeof(job),NIL,NIL)){
        DeleteProcThreadAttributeList(startup.attributes);error("DSH job: job-list attribute failed\n",1);
    }
    if(!UpdateProcThreadAttribute(startup.attributes,0,PROC_THREAD_ATTRIBUTE_HANDLE_LIST,streams,sizeof(streams),NIL,NIL)){
        DeleteProcThreadAttributeList(startup.attributes);error("DSH job: handle-list attribute failed\n",1);
    }
    startup.info.cb=sizeof(startup);startup.info.flags=STARTF_USESTDHANDLES;
    startup.info.input=streams[0];startup.info.output=streams[1];startup.info.error=streams[2];
    B created=CreateProcessW(argv[3],command,NIL,NIL,1,CREATE_SUSPENDED|EXTENDED_STARTUPINFO_PRESENT,NIL,NIL,&startup.info,&child);
    DeleteProcThreadAttributeList(startup.attributes);
    for(int i=0;i<3;i++){CloseHandle(streams[i]);streams[i]=NIL;}
    if(!created)error("DSH job: atomic nested-job process creation failed\n",1);
    if(stopping())finish('C',CANCEL_EXIT,drain(1));
    if(ResumeThread(child.thread)==0xffffffffUL)error("DSH job: ResumeThread failed\n",drain(1));
    for(;;){
        if(stopping())finish('C',CANCEL_EXIT,drain(1));
        D wait=WaitForSingleObject(child.process,25);
        if(wait==WAIT_TIMEOUT)continue;
        if(wait!=WAIT_OBJECT_0)error("DSH job: process wait failed\n",drain(1));
        D exitCode=INFRA_EXIT;
        if(!GetExitCodeProcess(child.process,&exitCode))error("DSH job: exit-code query failed\n",drain(1));
        /* The direct process ended. Terminate only remaining members of its own
         * job (never global dotnet/testhost processes), and prove zero active. */
        finish('D',exitCode,drain(0));
    }
}
