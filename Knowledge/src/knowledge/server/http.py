"""Bounded HTTP transport. Bind loopback behind an authenticated TLS proxy."""
import hmac
import logging
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from knowledge.shared.util import KnowledgeError, canonical_json, loads, require

MAX_BODY=2*1024*1024
MAX_RESPONSE=2*1024*1024
LOG=logging.getLogger(__name__)


class Metrics:
    def __init__(self):
        self.lock=threading.Lock()
        self.counts=Counter()
        self.duration=Counter()

    def observe(self,status,elapsed):
        with self.lock:
            self.counts[status]+=1
            self.duration[status]+=elapsed

    def render(self):
        with self.lock:
            return ('# TYPE knowledge_http_requests_total counter\n'+
                    ''.join(f'knowledge_http_requests_total{{status="{k}"}} {v}\n' for k,v in sorted(self.counts.items()))+
                    '# TYPE knowledge_http_duration_seconds_total counter\n'+
                    ''.join(f'knowledge_http_duration_seconds_total{{status="{k}"}} {v:.6f}\n' for k,v in sorted(self.duration.items()))).encode()


class Server(ThreadingHTTPServer):
    daemon_threads=True
    request_queue_size=64

    def __init__(self,address,storage,max_connections=32,metrics_token=None,init_token=None,sources=None):
        self.storage=storage
        self.metrics=Metrics()
        self.metrics_token=metrics_token
        require(init_token is None or 32<=len(init_token)<=256,'invalid-init-token')
        self.init_token=init_token
        self.sources=sources or {}
        self.slots=threading.BoundedSemaphore(max_connections)
        super().__init__(address,Handler)

    def process_request(self,request,address):
        if not self.slots.acquire(blocking=False):
            try:
                request.settimeout(1)
                request.sendall(b'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request,address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self,request,address):
        try:
            super().process_request_thread(request,address)
        finally:
            self.slots.release()


def dispatch(storage,authorization,body,init_token=None,sources=None):
    require(isinstance(authorization,str) and authorization.startswith('Bearer '),'unauthorized')
    token=authorization[7:]
    require(0<len(token)<=256,'unauthorized')
    request=loads(body.decode('utf-8'))
    require(isinstance(request,dict) and set(request)=={'project','action','request'},'invalid-request')
    require(isinstance(request['action'],str),'invalid-action')
    if request['action'] in ('initialize','initialize_status'):
        from . import initialization
        from .domain import bounded_text
        project=bounded_text(request['project'])
        payload=request['request'];require(isinstance(payload,dict),'invalid-request')
        operator=bool(init_token and hmac.compare_digest(token.encode(),init_token.encode()))
        if request['action']=='initialize_status':
            require(not operator,'forbidden')
            return initialization.status(storage,token,project,sources or {},payload)
        if operator:
            require(set(payload)=={'member_token'},'invalid-request')
            return initialization.start(storage,token,project,sources or {},bootstrap=True,member_token=payload['member_token'])
        require(payload=={},'forbidden')
        return initialization.start(storage,token,project,sources or {})
    require(not (init_token and hmac.compare_digest(token.encode(),init_token.encode())),'forbidden')
    return storage.execute(token,request['project'],request['action'],request['request'])


class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.0'
    server_version='KnowledgeServer/1'
    sys_version=''

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self,*args):
        # Request paths, tokens and source text must never enter logs.
        pass

    def send(self,status,data,content_type='application/json; charset=utf-8'):
        self.close_connection=True
        self.send_response(status)
        self.send_header('Content-Type',content_type)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        import hmac
        if self.path=='/healthz':
            self.send(200,b'{"ok":true,"kind":"liveness"}')
        elif self.path=='/metrics' and self.server.metrics_token and hmac.compare_digest(
                self.headers.get('Authorization','').encode(),('Bearer '+self.server.metrics_token).encode()):
            try:
                db_metrics=self.server.storage.metrics() if hasattr(self.server.storage,'metrics') else b''
                self.send(200,self.server.metrics.render()+db_metrics,'text/plain; version=0.0.4')
            except Exception:
                self.send(503,b'{"ok":false,"error":"metrics-unavailable"}')
        else:
            self.send(404,b'{"ok":false,"error":"not-found"}')

    def do_POST(self):
        start=time.monotonic()
        status=500
        try:
            require(self.path=='/v1/rpc','not-found')
            require(not self.headers.get('Transfer-Encoding'),'unsupported-transfer-encoding')
            length=self.headers.get_all('Content-Length') or []
            require(len(length)==1 and length[0].isascii() and length[0].isdigit() and len(length[0])<=8,'invalid-content-length')
            size=int(length[0])
            require(0<size<=MAX_BODY,'request-too-large')
            require(self.headers.get_content_type()=='application/json','invalid-content-type')
            body=self.rfile.read(size)
            require(len(body)==size,'incomplete-request')
            auth=self.headers.get_all('Authorization') or []
            require(len(auth)==1,'unauthorized')
            result=dispatch(self.server.storage,auth[0],body,self.server.init_token,self.server.sources)
            data=canonical_json(result).encode()
            require(len(data)<=MAX_RESPONSE,'response-too-large')
            status=200
        except (KnowledgeError,UnicodeError) as exc:
            code=exc.code if isinstance(exc,KnowledgeError) else 'invalid-utf8'
            status={'unauthorized':401,'forbidden':403,'self-review-forbidden':403,'organization-admin-required':403,
                    'not-found':404,'generation-conflict':409,'idempotency-conflict':409,
                    'already-reviewed':409,'request-too-large':413}.get(code,400)
            data=canonical_json({'ok':False,'error':code}).encode()
        except (OSError,TimeoutError):
            status=503
            data=b'{"ok":false,"error":"service-unavailable"}'
        except Exception as exc:
            # SQL driver messages may contain credentials, queries or payloads.
            LOG.warning('Knowledge RPC failed (%s)',type(exc).__name__)
            status=503
            data=b'{"ok":false,"error":"service-unavailable"}'
        finally:
            self.server.metrics.observe(status,time.monotonic()-start)
        try:
            self.send(status,data)
        except OSError:
            pass
