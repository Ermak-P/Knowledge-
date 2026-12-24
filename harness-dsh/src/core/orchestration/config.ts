import {realpathSync,statSync} from 'node:fs'
import {isAbsolute,relative,resolve,sep} from 'node:path'
import {projectRoot} from '../../dotnet/index.ts'
import {evidenceBase} from '../evidence/check-evidence.ts'
import {validateAnalyzerPath} from '../../dotnet/compiler/semantic-build.ts'
import {validateNativeTaskAssembly} from '../../dotnet/discovery/msbuild-graph.ts'
import {recoveryLimits} from '../recovery/recovery-policy.ts'
import {roleOutputLimits,defaultAgentTextLimit} from '../recovery/agent-progress.ts'
import {roles} from './role-policy.ts'

// Settings consumed by the shared runtime or its two platform adapters.
const supportedSettings=new Set(["workspace","checkEvidenceDirectory","experimentalSemanticCompilation","semanticFactsAnalyzer","experimentalEvaluatedGraph","experimentalCompilerProvenance","nativeTaskAssembly","discoveredFacts","concludeRootTurn","recoveryLimits","maxAttempts","fingerprintStrategy","fingerprintBudgetMs","fingerprintRecoveryBudgetMs","fingerprintMetrics","checkTimeoutMs","knowledgeReadTimeoutMs","knowledgeDiscoveryPython","knowledgeWriter","roleOutputLimits","agentTextLimit","readOnlyTools","presets","subagentReasoningEffort","planApproval","tddMode","trustedLocalExecution","opencodeAgents"])
export function assertKnownEngineeringSettings(config){
  if(!config||typeof config!=='object'||Array.isArray(config))throw Error('invalid engineering settings')
  const unknown=Object.keys(config).filter(key=>!supportedSettings.has(key)).sort()
  if(unknown.length)throw Error('unknown engineering settings: '+unknown.join(', '))
}

// Native registration takes precedence over legacy implicit Harness writes.
export function knowledgeWriteOwner(mode,native,python){
  return native?'standalone':mode==='standalone'||!python?'none':'harness'
}

// Validate and resolve configuration before mounting any runtime hooks.
export function resolveEngineeringConfig(config){
  assertKnownEngineeringSettings(config)
  if(typeof config?.workspace!=='string'||!config.workspace)throw Error('harness-dsh requires an explicit workspace repository root')
  const root=projectRoot(config.workspace)
  const checkEvidenceBase=evidenceBase(root,config.checkEvidenceDirectory)
  if(config.experimentalSemanticCompilation!==undefined&&typeof config.experimentalSemanticCompilation!=='boolean')throw Error('invalid experimentalSemanticCompilation')
  const semanticAnalyzer=config.semanticFactsAnalyzer===undefined?undefined:validateAnalyzerPath(root,config.semanticFactsAnalyzer)
  if(semanticAnalyzer&&config.experimentalSemanticCompilation!==true)throw Error('semanticFactsAnalyzer requires experimentalSemanticCompilation: true')
  if(semanticAnalyzer&&config.experimentalEvaluatedGraph!==true)throw Error('semanticFactsAnalyzer requires experimentalEvaluatedGraph: true to check existing MSBuild hooks')
  if(config.experimentalEvaluatedGraph!==undefined&&typeof config.experimentalEvaluatedGraph!=='boolean'||config.experimentalEvaluatedGraph===true&&config.experimentalSemanticCompilation!==true)throw Error('experimentalEvaluatedGraph requires experimentalSemanticCompilation: true')
  if(config.experimentalCompilerProvenance!==undefined&&typeof config.experimentalCompilerProvenance!=='boolean'||config.experimentalCompilerProvenance===true&&config.experimentalEvaluatedGraph!==true)throw Error('experimentalCompilerProvenance requires experimentalEvaluatedGraph: true')
  const nativeTaskAssembly=config.experimentalEvaluatedGraph===true?validateNativeTaskAssembly(root,config.nativeTaskAssembly):undefined
  if(config.discoveredFacts!==undefined&&typeof config.discoveredFacts!=='boolean')throw Error('invalid discoveredFacts')
  if(config.concludeRootTurn!==undefined&&typeof config.concludeRootTurn!=='boolean')throw Error('invalid concludeRootTurn')
  const recoveryConfig=recoveryLimits(config.recoveryLimits??{})
  const maxAttempts=config.maxAttempts??3
  if(!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>10)throw Error('invalid maxAttempts')
  const fingerprintStrategy=config.fingerprintStrategy??'auto'
  if(!['auto','legacy','native','combined','parallel','directory'].includes(fingerprintStrategy))throw Error('invalid fingerprintStrategy')
  const budgetMs=config.fingerprintBudgetMs??60000
  if(!Number.isInteger(budgetMs)||budgetMs<150||budgetMs>60000)throw Error('invalid fingerprintBudgetMs')
  const recoveryBudgetMs=config.fingerprintRecoveryBudgetMs??Math.max(30000,budgetMs)
  if(!Number.isInteger(recoveryBudgetMs)||recoveryBudgetMs<0||recoveryBudgetMs>60000||(recoveryBudgetMs!==0&&recoveryBudgetMs<budgetMs))throw Error('invalid fingerprintRecoveryBudgetMs')
  const timeoutMs=config.checkTimeoutMs??300000
  if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>3600000)throw Error('invalid checkTimeoutMs')
  const knowledgeReadTimeoutMs=config.knowledgeReadTimeoutMs??8000
  if(!Number.isInteger(knowledgeReadTimeoutMs)||knowledgeReadTimeoutMs<1000||knowledgeReadTimeoutMs>60000)throw Error('invalid knowledgeReadTimeoutMs')
  const knowledgeWriter=config.knowledgeWriter??'auto'
  if(!['auto','standalone','harness'].includes(knowledgeWriter))throw Error('invalid knowledgeWriter')
  if(knowledgeWriter==='harness'&&!config.knowledgeDiscoveryPython)throw Error('knowledgeWriter harness requires knowledgeDiscoveryPython')
  let knowledgeDiscoveryPython
  if(config.knowledgeDiscoveryPython!==undefined){
    const value=config.knowledgeDiscoveryPython
    if(typeof value!=='string'||!isAbsolute(value)||/[\r\n"\x00$&;!%^\x60]/.test(value))throw Error('knowledgeDiscoveryPython requires an absolute trusted Python interpreter')
    // Invoke the configured venv path rather than its symlink target.
    knowledgeDiscoveryPython=resolve(value)
    const resolved=realpathSync.native(knowledgeDiscoveryPython)
    if(!statSync(resolved).isFile()||[knowledgeDiscoveryPython,resolved].some(path=>{
      const rel=relative(root,path);return !(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))
    }))throw Error('knowledgeDiscoveryPython must be an installed interpreter outside the workspace')
  }
  if(config.roleOutputLimits!==undefined&&(!config.roleOutputLimits||typeof config.roleOutputLimits!=='object'||Array.isArray(config.roleOutputLimits)))throw Error('invalid roleOutputLimits')
  const outputLimits={...roleOutputLimits,...(config.roleOutputLimits??{})}
  if(Object.keys(outputLimits).some(r=>!roles.includes(r)||!Number.isInteger(outputLimits[r])||outputLimits[r]<512||outputLimits[r]>65536))throw Error('invalid roleOutputLimits')
  const agentTextLimit=config.agentTextLimit??defaultAgentTextLimit
  if(!Number.isInteger(agentTextLimit)||agentTextLimit<2048||agentTextLimit>131072)throw Error('invalid agentTextLimit')
  const trustedReads=new Set(config.readOnlyTools??[])
  if([...trustedReads].some(n=>typeof n!=='string'||!(n.startsWith('mcp__')||n==='lsp')))throw Error('readOnlyTools must contain exact, manually audited MCP tool names or the native lsp tool')
  const presets=config.presets??{}
  if(typeof presets!=='object'||Array.isArray(presets)||Object.entries(presets).some(([role,value])=>!roles.includes(role)||value!==null&&(typeof value!=='string'||!value.trim())))throw Error('invalid presets')
  // Override inherited effort only on routes that advertise off.
  const subagentReasoningEffort=config.subagentReasoningEffort??'off'
  if(!['off','inherit'].includes(subagentReasoningEffort))throw Error('invalid subagentReasoningEffort')
  const approval=config.planApproval??'auto'
  if(!['auto','always','on-request'].includes(approval))throw Error('invalid planApproval')
  const tddMode=config.tddMode??'auto'
  if(!['auto','off'].includes(tddMode))throw Error('invalid tddMode')
  return {root,checkEvidenceBase,semanticAnalyzer,nativeTaskAssembly,recoveryConfig,maxAttempts,fingerprintStrategy,budgetMs,recoveryBudgetMs,timeoutMs,knowledgeReadTimeoutMs,knowledgeWriter,...(knowledgeDiscoveryPython?{knowledgeDiscoveryPython}:{}),outputLimits,agentTextLimit,trustedReads,presets,subagentReasoningEffort,approval,tddMode}
}
