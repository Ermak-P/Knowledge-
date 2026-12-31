"""Run the trusted external Roslyn analyzer on bounded input."""
from pathlib import Path
import os
import shutil
import subprocess
import tempfile
from .project import safe_path
from .util import canonical_json, loads, require
from .semantic_contract import MAX_OUTPUT

def run_analyzer(root,analyzer,request,timeout):
    require(isinstance(analyzer,str) and Path(analyzer).is_absolute(),'semantic-analyzer-absolute-path-required')
    dotnet=shutil.which('dotnet')
    if not dotnet:return None,'dotnet-sdk-unavailable'
    path=safe_path(Path(analyzer))
    if not path.is_file():return None,'semantic-analyzer-not-installed'
    path=path.resolve(strict=True)
    require(path.is_file() and path.suffix.lower()=='.dll' and not path.is_relative_to(root),
            'semantic-analyzer-must-be-trusted-external-dll')
    exe=Path(dotnet).resolve(strict=True)
    require(exe.is_file() and not exe.is_relative_to(root),'semantic-dotnet-must-be-trusted')
    env={k:v for k,v in os.environ.items() if k.upper() in {
        'PATH','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','DOTNET_ROOT','DOTNET_ROOT_X64','DOTNET_ROOT_ARM64'}}
    env.update(DOTNET_CLI_TELEMETRY_OPTOUT='1',DOTNET_NOLOGO='1',DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1')
    raw=canonical_json(request).encode('utf-8')
    require(len(raw)<=96*1024*1024,'semantic-input-budget')
    with tempfile.TemporaryDirectory(prefix='knowledge-semantic-') as cwd, tempfile.TemporaryFile() as incoming, tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        incoming.write(raw);incoming.seek(0)
        try:
            outcome=subprocess.run([str(exe),str(path)],cwd=cwd,env=env,stdin=incoming,stdout=output,stderr=errors,timeout=timeout)
        except subprocess.TimeoutExpired:return None,'semantic-analyzer-timeout'
        except OSError:return None,'semantic-analyzer-unavailable'
        if outcome.returncode:
            errors.seek(0);reason=errors.read(256).decode('utf-8','replace').strip()
            return None,reason if reason in ('semantic-symbol-budget','semantic-edge-budget','semantic-di-budget') else 'semantic-analyzer-failed'
        output.seek(0);data=output.read(MAX_OUTPUT+1)
        require(len(data)<=MAX_OUTPUT,'semantic-output-budget')
        return loads(data.decode('utf-8')),None
