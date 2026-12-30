"""Read-only multi-user HTTP load benchmark for a deployed Knowledge server.
Tokens are supplied through KNOWLEDGE_LOAD_TOKENS (JSON array).
"""
import argparse
import concurrent.futures
import json
import os
import time
import urllib.request
from urllib.parse import urlsplit


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--url',required=True)
    parser.add_argument('--project',required=True)
    parser.add_argument('--task',required=True)
    parser.add_argument('--requests',type=int,default=200)
    parser.add_argument('--workers',type=int,default=8)
    args=parser.parse_args()
    url=urlsplit(args.url)
    if url.username or url.password or url.query or url.fragment or (url.scheme!='https' and not (url.scheme=='http' and url.hostname in ('127.0.0.1','localhost','::1'))):
        parser.error('use HTTPS or loopback HTTP')
    tokens=json.loads(os.environ['KNOWLEDGE_LOAD_TOKENS'])
    if not isinstance(tokens,list) or len(tokens)<2 or not all(isinstance(t,str) and t for t in tokens):
        parser.error('provide at least two distinct authorized user tokens')
    if len(set(tokens))<2 or not 1<=args.workers<=128 or not 1<=args.requests<=100000:
        parser.error('invalid benchmark limits')
    endpoint=args.url.rstrip('/')+'/v1/rpc'
    body=json.dumps({'project':args.project,'action':'context','request':{'task':args.task,'max_items':10}}).encode()

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs):
            return None

    def call(i):
        start=time.perf_counter()
        try:
            opener=urllib.request.build_opener(NoRedirect())
            req=urllib.request.Request(endpoint,body,{'Authorization':'Bearer '+tokens[i%len(tokens)],'Content-Type':'application/json'})
            with opener.open(req,timeout=30) as response:
                value=json.loads(response.read(2*1024*1024+1))
                if value.get('ok') is not True:
                    raise ValueError('server error')
            return (time.perf_counter()-start)*1000,True
        except Exception:
            return (time.perf_counter()-start)*1000,False

    start=time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        results=list(pool.map(call,range(args.requests)))
    elapsed=time.perf_counter()-start
    latencies=sorted(ms for ms,ok in results if ok)
    def percentile(p):
        return round(latencies[min(len(latencies)-1,int((len(latencies)-1)*p))],2) if latencies else None
    result={'requests':len(results),'users':len(set(tokens)),'workers':args.workers,'successes':len(latencies),
            'errors':len(results)-len(latencies),'elapsed_seconds':round(elapsed,3),'successful_rps':round(len(latencies)/elapsed,2),
            'p50_ms':percentile(.5),'p95_ms':percentile(.95),'p99_ms':percentile(.99)}
    print(json.dumps(result,indent=2))
    return int(result['errors']>0)


if __name__=='__main__':
    raise SystemExit(main())
