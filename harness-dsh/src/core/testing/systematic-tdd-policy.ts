// Host-only canonical evidence. These contracts are not model tool schemas.
// A qualified native adapter must supply actual closure, fingerprints,
// isolation and publication; the pure policy cannot establish those facts.
const string=v=>typeof v==='string'&&v.trim().length>0
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const exactList=a=>Array.isArray(a)&&a.length>0&&a.every(string)&&new Set(a).size===a.length
export function canonical(value){
  if(value===null||typeof value==='boolean'||typeof value==='string'||typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value)
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']'
  if(value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype)return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}'
  throw Error('non-JSON evidence')
}
export function relativeInput(path){
  return string(path)&&!path.includes('\\')&&!path.includes(':')&&!path.includes('\0')&&!path.startsWith('/')&&path.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!/[. ]$/.test(p)&&!/^\.git$/i.test(p)&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))
}
const validPaths=paths=>exactList(paths)&&paths.every(relativeInput)&&new Set(paths.map(p=>p.toLowerCase())).size===paths.length
const identityFields=['runId','taskId','testContractId','checkpointId','checkpointHash','frozenTestHash','commandHash','workspaceFingerprint','verifierIdentity']
export function validateDefectProof(proof,live,hash,now){
  if(!live||!['criterionIds','failedIdentities','testPaths','productionPaths','evidenceArtifacts'].every(k=>Array.isArray(live[k])))return 'missing trusted live proof context'
  if(proof?.schemaVersion!==1||!string(proof.proofId)||!string(proof.justification)||proof.justification.length>8000)return 'invalid proof identity'
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(proof.createdAt)||!Number.isSafeInteger(proof.expiresAt)||proof.createdAt>now||proof.expiresAt<=now||proof.expiresAt-proof.createdAt>1800000)return 'expired or invalid proof lifetime'
  if(identityFields.some(k=>!string(proof[k])||proof[k]!==live[k]))return 'stale or foreign proof'
  if(['checkpointHash','frozenTestHash','commandHash','evidenceHash'].some(k=>!digest(proof[k])))return 'invalid evidence digest'
  if(!exactList(proof.criterionIds)||proof.criterionIds.some(k=>!live.criterionIds.includes(k))||!exactList(proof.testIdentities)||proof.testIdentities.some(k=>!live.failedIdentities.includes(k)))return 'unbound criterion or test identity'
  if(!validPaths(proof.authorizedPaths)||proof.authorizedPaths.some(p=>!live.testPaths.includes(p)||!p.endsWith('.cs')||live.productionPaths.includes(p)))return 'unauthorized test paths'
  if(proof.defectKind!=='test-defect'||!['requirement-contradiction','reference-oracle','semantic-diagnostic'].includes(proof.evidenceType))return 'unsupported proof cause'
  if(!Array.isArray(proof.evidenceArtifacts)||!proof.evidenceArtifacts.length||proof.evidenceArtifacts.some(a=>!string(a?.id)||!digest(a.sha256))||new Set(proof.evidenceArtifacts.map(a=>a.id)).size!==proof.evidenceArtifacts.length)return 'invalid artifact inventory'
  if(canonical(proof.evidenceArtifacts)!==canonical(live.evidenceArtifacts)||hash(canonical(live.evidenceArtifacts))!==proof.evidenceHash)return 'evidence artifacts changed'
  if(proof.verifierIdentity===live.testingIdentity||proof.verifierIdentity===live.codingIdentity||live.independentVerifier!==true)return 'non-independent verifier'
  return null
}
// Authorization is process-local. JSON evidence may be persisted for audit,
// but deserializing it must never recreate a live repair capability.
const issuedProofs=new WeakMap()
function freezeProof(value){
  if(value&&typeof value==='object'){for(const child of Object.values(value))freezeProof(child);Object.freeze(value)}
  return value
}
export function assertMintedDefectProof(proof){
  if(!proof||typeof proof!=='object'||!issuedProofs.has(proof)||issuedProofs.get(proof)!==canonical(proof))throw Error('defect proof was not issued by this host or was altered')
}
// Only the host may mint this object from its verified context. The model
// supplies a diagnosis, not fingerprints, identities, expiry or artifacts.
export function mintDefectProof(live,diagnosis,{proofId,now,ttlMs=300000},hash){
  const proof={schemaVersion:1,proofId,createdAt:now,expiresAt:now+ttlMs,...Object.fromEntries(identityFields.map(k=>[k,live[k]])),defectKind:'test-defect',evidenceType:diagnosis.evidenceType,criterionIds:[...diagnosis.criterionIds],testIdentities:[...diagnosis.testIdentities],authorizedPaths:[...diagnosis.authorizedPaths],justification:diagnosis.justification,evidenceArtifacts:JSON.parse(canonical(live.evidenceArtifacts)),evidenceHash:hash(canonical(live.evidenceArtifacts))}
  const invalid=validateDefectProof(proof,live,hash,now)
  if(invalid)throw Error(invalid)
  freezeProof(proof)
  issuedProofs.set(proof,canonical(proof))
  return proof
}
export function checkpointManifest({runId,taskId,closure,entries,externalInputs,commandHash,sourceFingerprint,observedOnly=false},hash){
  if(!string(runId)||!string(taskId)||!string(sourceFingerprint)||(closure?.qualified!==true&&!(observedOnly&&closure?.qualified===false))||!digest(closure.identity)||!digest(commandHash)||!Array.isArray(externalInputs)||externalInputs.some(x=>!string(x?.id)||!digest(x.sha256))||new Set(externalInputs.map(x=>x.id)).size!==externalInputs.length)throw Error('checkpoint closure not qualified')
  if(!Array.isArray(entries)||!validPaths(entries.map(e=>e.path))||entries.some(e=>e.kind!=='missing'&&(e.kind!=='file'||!digest(e.sha256)||!Number.isSafeInteger(e.bytes)||e.bytes<0)))throw Error('invalid checkpoint entries')
  const manifest={schemaVersion:1,runId,taskId,sourceFingerprint,closureIdentity:closure.identity,...(closure.qualified===false?{replayEligible:false,qualification:'source-inventory-only'}:{}),commandHash,entries:entries.map(e=>e.kind==='missing'?{path:e.path,kind:'missing'}:{path:e.path,kind:'file',bytes:e.bytes,sha256:e.sha256}).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0),externalInputs:[...externalInputs].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)}
  return {manifest,checkpointHash:hash(canonical(manifest))}
}
export function validateReplay(oldContract,newContract){
  // Stable identities must be relative to the logical project/framework,
  // not absolute DLL paths in two different worktrees. Adapter must verify
  // the mapping against evaluated project provenance before supplying these.
  for(const key of ['testIdentities','expectedFailures','criterionIds']){
    const a=oldContract?.[key],b=newContract?.[key]
    if(!exactList(a)||!exactList(b)||canonical([...a].sort())!==canonical([...b].sort()))return 'replay changed '+key
  }
  if(!digest(oldContract.commandHash)||oldContract.commandHash!==newContract.commandHash)return 'replay changed logical command'
  return null
}
// TDD-07: absence of any provenance field disables caching. The native
// adapter must obtain these from the actual evaluated compilation.
export function semanticCacheKey(inputs,hash){
  const fields=['sources','references','framework','compilerOptions','msbuildInputs','analyzerConfig','analyzerBinaries','roslynBinaries','toolchain']
  if(!inputs||fields.some(k=>!digest(inputs[k])))return null
  return hash(canonical(Object.fromEntries(fields.map(k=>[k,inputs[k]]))))
}
export function createSemanticCache(hash,limit=64){
  if(!Number.isInteger(limit)||limit<1||limit>256)throw Error('invalid semantic cache capacity')
  const entries=new Map()
  return {get(inputs){const key=semanticCacheKey(inputs,hash),value=key&&entries.get(key);return value?JSON.parse(value):undefined},
    put(inputs,receipt){const key=semanticCacheKey(inputs,hash)
      if(!key||receipt?.verified!==true||receipt.inputKey!==key||!['pass','fail'].includes(receipt.status))return false
      const data=canonical(receipt);if(data.length>262144)return false
      entries.delete(key);entries.set(key,data);while(entries.size>limit)entries.delete(entries.keys().next().value)
      return true
    },clear(){entries.clear()}}
}
// Optional techniques are never acceptance evidence or repair authority.
export function optionalMutationDecision({enabled,green,available,budgetMs,scope}){
  if(!enabled)return {status:'skipped',reason:'disabled'}
  if(green?.status!=='pass'||!string(green.fingerprint))return {status:'skipped',reason:'trusted GREEN required'}
  if(!available)return {status:'skipped',reason:'local tool unavailable'}
  if(!Number.isSafeInteger(budgetMs)||budgetMs<1000||budgetMs>300000||!validPaths(scope))return {status:'skipped',reason:'bounded scope and budget required'}
  return {status:'eligible',budgetMs,scope:[...scope]}
}
export function validatePropertyPlan(properties,criterionIds){
  if(!Array.isArray(properties)||!Array.isArray(criterionIds))return 'invalid property inventory'
  const ids=new Set()
  for(const p of properties){
    if(!string(p?.id)||ids.has(p.id)||!criterionIds.includes(p.criterionId)||!string(p.statement)||!string(p.requirementBasis)||!string(p.counterexample)||p.independentReview!=='accepted')return 'property lacks requirement, counterexample or independent review'
    ids.add(p.id)
  }
  return null
}
