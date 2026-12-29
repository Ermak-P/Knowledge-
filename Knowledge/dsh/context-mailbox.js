// Session-local in-flight requests. A shared maintenance operation may have
// multiple different query owners; the operation ID is not a response ID.
// Bounded admission: overflow skips deferred delivery, never delays a caller.
export const MAX_DEFERRED_CONTEXTS=4;
export function createContextMailbox(){
  const pending=new WeakMap();
  const jobs=session=>pending.get(session)??new Map();
  return {
    count:session=>jobs(session).size,
    add(session,job){
      const current=jobs(session);
      if(current.size>=MAX_DEFERRED_CONTEXTS)return false;
      current.set(job.requestId,job);pending.set(session,current);return true;
    },
    has:(session,job)=>jobs(session).get(job.requestId)===job,
    remove(session,job){
      const current=jobs(session);
      if(current.get(job.requestId)===job)current.delete(job.requestId);
      if(!current.size)pending.delete(session);
    },
    forAgent:(session,agent)=>[...jobs(session).values()].filter(job=>job.agent===agent),
    abort(session){
      for(const job of jobs(session).values())job.controller.abort();
      pending.delete(session);
    }
  };
}
