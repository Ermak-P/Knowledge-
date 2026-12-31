import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

// One immutable maintenance scope, owned by the plugin rather than a turn.
export function startProjectFlight(flights,key,lifetime,start) {
  lifetime.throwIfAborted();
  const existing=flights.get(key);
  if(existing)return existing;
  const flight={id:randomUUID()};
  flights.set(key,flight);
  flight.promise=Promise.resolve().then(()=>{
    lifetime.throwIfAborted();
    return start(lifetime);
  }).finally(()=>{if(flights.get(key)===flight)flights.delete(key);});
  flight.promise.catch(()=>{});
  return flight;
}

// Only transient lock contention is retryable; conflicts, stale source and
// other validation failures must not be retried. Each attempt reacquires
// host serialization and rechecks its requested revision before a write.
export function busyError(error){
  const message=error instanceof Error?error.message:String(error);
  let code=message.replace(/^Knowledge: /,'');
  try{code=JSON.parse(code).error;}catch{}
  return ['maintenance-busy','project-writer-busy','store-busy-retry'].includes(code);
}

export async function retryBusy(signal,attempt,onRetry=()=>{}){
  const backoff=[100,250,500,1000,2000];
  for(let i=0;;i++){
    signal.throwIfAborted();
    try{return await attempt();}
    catch(error){
      if(!busyError(error)||i===backoff.length)throw error;
      onRetry(i+1);
      await delay(backoff[i],undefined,{signal});
    }
  }
}
