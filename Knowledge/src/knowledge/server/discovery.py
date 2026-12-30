"""Server-owned Git Discovery. No client path, revision or shell execution."""
from pathlib import Path
from knowledge.core.discovery_source import git, primary_inventory, primary_blobs, extract, VERSION
from knowledge.core.util import require, digest


def scan(config, previous, old_rows):
    require(isinstance(config,dict) and set(config)=={'root','ref'},'invalid-source-configuration')
    root=Path(config['root']).resolve(strict=True)
    ref=config['ref']
    require(isinstance(ref,str) and ref.startswith('refs/remotes/') and not ref.endswith('/HEAD'),'invalid-source-ref')
    revision=git(root,'rev-parse','--verify',ref+'^{commit}',required=True)
    require(len(revision) in (40,64) and all(c in '0123456789abcdef' for c in revision),'invalid-source-revision')
    inventory=primary_inventory(root,ref,revision,previous)
    files=inventory['files']
    results={}
    needed={}
    for path,entry in files.items():
        old=old_rows.get(path)
        same_policy=previous and previous.get('policy')==inventory['policy'] and previous.get('extractor')==VERSION
        if old and same_policy and all(old[0].get(k)==entry.get(k) for k in ('primary_blob','hash','partition','partition_ambiguous')):
            results[path]=({**entry,**{k:v for k,v in old[0].items() if k in ('analysis_status','analysis_reason')}},old[1])
        elif entry.get('hash') and path.endswith(('.cs','.csproj')):
            needed[path]=entry
        else:
            results[path]=(entry,[])
    for path,raw in primary_blobs(root,needed):
        entry=dict(needed[path],_source_policy=inventory['policy'])
        observations,status,reason=extract(root,path,entry,raw=raw)
        results[path]=(dict(needed[path],analysis_status=status,analysis_reason=reason),observations)
    # Never silently publish an old reference after another actor advanced it.
    require(git(root,'rev-parse','--verify',ref+'^{commit}',required=True)==revision,'source-ref-changed')
    metadata={k:v for k,v in inventory.items() if k!='files'}
    metadata['mode']='lexical-only'
    metadata['file_count']=len(files)
    metadata['changed_count']=sum(old_rows.get(p)!=v for p,v in results.items())+len(old_rows.keys()-results.keys())
    return metadata,results
