import {randomUUID} from 'node:crypto';
// The worker owns the immutable root, not the initiating subscriber.
// Cancelling one waiting agent must not kill a refresh needed by another.
export function subscribeUpdate(updates,key,signal,lifetime,start) {
  signal.throwIfAborted();
  let shared=updates.get(key);
  if (!shared || shared.controller.signal.aborted) {
    const controller=new AbortController();
    shared={controller,subscribers:0,id:randomUUID()};
    updates.set(key,shared);
    const job=shared;
    job.promise=Promise.resolve().then(()=>start(AbortSignal.any([lifetime,controller.signal])))
      .finally(()=>{if(updates.get(key)===job) updates.delete(key);});
    // The last subscriber may have left before the process range settles.
    job.promise.catch(()=>{});
  }
  shared.subscribers++;
  let abort;
  const cancelled=new Promise((_,reject)=>{
    abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
  });
  return Promise.race([shared.promise,cancelled]).finally(()=>{
    signal.removeEventListener('abort',abort);
    if (--shared.subscribers===0 && updates.get(key)===shared)
      shared.controller.abort();
  });
}
