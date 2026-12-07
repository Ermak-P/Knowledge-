/** @typedef {{type?:string|string[],oneOf?:StructuredSchema[],properties?:Record<string,StructuredSchema>,required?:string[],additionalProperties?:boolean|StructuredSchema,items?:StructuredSchema,enum?:unknown[],const?:unknown,description?:string,title?:string}} StructuredSchema */
/** @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  if (Array.isArray(value)) return '['+value.map(canonicalJson).join(',')+']'
  if (!value || typeof value !== 'object' || ![Object.prototype,null].includes(Object.getPrototypeOf(value))) throw Error('not JSON')
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonicalJson(/** @type {Record<string,unknown>} */ (value)[k])).join(',')+'}'
}
/** @param {StructuredSchema} schema @param {string} path */
export function assertStructuredSchema(schema,path='schema'){
  /** @param {string} reason @returns {never} */
  const fail=reason=>{throw Error(path+': '+reason)}
  if(!schema||typeof schema!=='object'||Array.isArray(schema))fail('invalid schema')
  const allowed=new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title'])
  for(const key of Object.keys(schema))if(!allowed.has(key))fail('unsupported keyword '+key)
  if(schema.type!==undefined){
    const types=Array.isArray(schema.type)?schema.type:[schema.type]
    if(!types.length||!types.every(t=>['object','array','string','boolean','number','integer','null'].includes(t)))fail('unsupported type')
  }
  if(schema.properties!==undefined){
    if(!schema.properties||typeof schema.properties!=='object'||Array.isArray(schema.properties))fail('invalid properties')
    for(const [k,v] of Object.entries(schema.properties))assertStructuredSchema(v,path+'.'+k)
  }
  if(schema.required!==undefined&&(!Array.isArray(schema.required)||!schema.required.every(k=>typeof k==='string')))fail('invalid required')
  if(schema.oneOf!==undefined){
    if(!Array.isArray(schema.oneOf)||!schema.oneOf.length)fail('invalid oneOf')
    schema.oneOf.forEach((s,i)=>assertStructuredSchema(s,path+'.oneOf.'+i))
  }
  if(schema.items!==undefined)assertStructuredSchema(schema.items,path+'.items')
  if(schema.additionalProperties!==undefined&&typeof schema.additionalProperties!=='boolean')assertStructuredSchema(schema.additionalProperties,path+'.additionalProperties')
  if(schema.enum!==undefined){
    if(!Array.isArray(schema.enum)||!schema.enum.length)fail('invalid enum')
    schema.enum.forEach(canonicalJson)
  }
  if(Object.hasOwn(schema,'const'))canonicalJson(schema.const)
}
/** @param {StructuredSchema} schema @param {unknown} value @param {string} path */
export function assertStructuredValue(schema, value, path=' {
  assertStructuredSchema(schema)
  canonicalJson(value)
  /** @param {string} reason @returns {never} */
  const fail=reason=>{throw Error(path+': '+reason)}
  if (!schema || typeof schema!=='object' || Array.isArray(schema)) fail('invalid schema')
  const allowed=new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title'])
  for(const key of Object.keys(schema)) if(!allowed.has(key)) fail('unsupported keyword '+key)
  if(schema.type!==undefined) {
    const types=Array.isArray(schema.type)?schema.type:[schema.type]
    /** @param {string} t */
    const check=t=>(/** @type {Record<string,boolean>} */ ({object:value!==null&&typeof value==='object'&&!Array.isArray(value),array:Array.isArray(value),string:typeof value==='string',boolean:typeof value==='boolean',number:typeof value==='number'&&Number.isFinite(value),integer:Number.isInteger(value),null:value===null}))[t]===true
    if(!types.length||!types.every(t=>['object','array','string','boolean','number','integer','null'].includes(t))) fail('unsupported type')
    if(!types.some(check)) fail('incorrect type')
  }
  if(Object.hasOwn(schema,'const')&&canonicalJson(schema.const)!==canonicalJson(value)) fail('const mismatch')
  if(schema.enum!==undefined&&(!Array.isArray(schema.enum)||!schema.enum.some(x=>canonicalJson(x)===canonicalJson(value)))) fail('enum mismatch')
  if(schema.oneOf!==undefined) {
    if(!Array.isArray(schema.oneOf)||!schema.oneOf.length) fail('invalid oneOf')
    let matches=0
    for(const sub of schema.oneOf){try{assertStructuredValue(sub,value,path);matches++}catch{}}
    if(matches!==1) fail('oneOf must match exactly once')
  }
  if(Array.isArray(value)&&schema.items!==undefined) value.forEach((v,i)=>assertStructuredValue(/** @type {StructuredSchema} */ (schema.items),v,path+'['+i+']'))
  if(value!==null&&typeof value==='object'&&!Array.isArray(value)){
    const props=schema.properties??{}
    for(const key of schema.required??[]) if(!Object.hasOwn(value,key)) fail('missing '+key)
    for(const [key,v] of Object.entries(value)){
      if(Object.hasOwn(props,key)) assertStructuredValue(/** @type {StructuredSchema} */ (props[key]),v,path+'.'+key)
      else if(schema.additionalProperties===false) fail('unexpected '+key)
      else if(schema.additionalProperties&&typeof schema.additionalProperties==='object') assertStructuredValue(schema.additionalProperties,v,path+'.'+key)
    }
  }
}
export {canonicalJson}
) {
  assertStructuredSchema(schema)
  canonicalJson(value)
  /** @param {string} reason @returns {never} */
  const fail=reason=>{throw Error(path+': '+reason)}
  if (!schema || typeof schema!=='object' || Array.isArray(schema)) fail('invalid schema')
  const allowed=new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title'])
  for(const key of Object.keys(schema)) if(!allowed.has(key)) fail('unsupported keyword '+key)
  if(schema.type!==undefined) {
    const types=Array.isArray(schema.type)?schema.type:[schema.type]
    const check=t=>({object:value!==null&&typeof value==='object'&&!Array.isArray(value),array:Array.isArray(value),string:typeof value==='string',boolean:typeof value==='boolean',number:typeof value==='number'&&Number.isFinite(value),integer:Number.isInteger(value),null:value===null})[t]===true
    if(!types.length||!types.every(t=>['object','array','string','boolean','number','integer','null'].includes(t))) fail('unsupported type')
    if(!types.some(check)) fail('incorrect type')
  }
  if(Object.hasOwn(schema,'const')&&canonicalJson(schema.const)!==canonicalJson(value)) fail('const mismatch')
  if(schema.enum!==undefined&&(!Array.isArray(schema.enum)||!schema.enum.some(x=>canonicalJson(x)===canonicalJson(value)))) fail('enum mismatch')
  if(schema.oneOf!==undefined) {
    if(!Array.isArray(schema.oneOf)||!schema.oneOf.length) fail('invalid oneOf')
    let matches=0
    for(const sub of schema.oneOf){try{assertStructuredValue(sub,value,path);matches++}catch{}}
    if(matches!==1) fail('oneOf must match exactly once')
  }
  if(Array.isArray(value)&&schema.items!==undefined) value.forEach((v,i)=>assertStructuredValue(schema.items,v,path+'['+i+']'))
  if(value!==null&&typeof value==='object'&&!Array.isArray(value)){
    const props=schema.properties??{}
    for(const key of schema.required??[]) if(!Object.hasOwn(value,key)) fail('missing '+key)
    for(const [key,v] of Object.entries(value)){
      if(Object.hasOwn(props,key)) assertStructuredValue(props[key],v,path+'.'+key)
      else if(schema.additionalProperties===false) fail('unexpected '+key)
      else if(schema.additionalProperties&&typeof schema.additionalProperties==='object') assertStructuredValue(schema.additionalProperties,v,path+'.'+key)
    }
  }
}
export {canonicalJson}
