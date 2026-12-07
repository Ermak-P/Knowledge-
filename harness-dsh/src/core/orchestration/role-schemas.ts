import {compactPlanReviewSchema} from '../planning/requirement-trace.ts'
import {compactReviewSchema,compactFinalReviewSchema} from '../testing/compact-review.ts'
import {architecturePlanSchema,planConfirmationSchema,testingScopeSchema} from '../planning/architecture-plan.ts'
import {frozenProposalSchema,compactFrozenProposalSchema} from '../testing/repair-proposal.ts'
import {groundedGreenDiagnosisSchema,compactGreenDiagnosisSchema} from '../testing/test-review-policy.ts'

export const resultSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    }
  },
  "required": [
    "verdict",
    "detail"
  ],
  "additionalProperties": false
}

export const verificationSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    },
    "criteria": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "verdict": {
            "type": "string",
            "enum": [
              "pass",
              "rework",
              "blocked"
            ]
          },
          "detail": {
            "type": "string"
          },
          "paths": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "required": [
          "id",
          "verdict",
          "detail",
          "paths"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "verdict",
    "detail",
    "criteria"
  ],
  "additionalProperties": false
}

// Model-facing author schema: disposition only; independent Verification owns coverage evidence.
export const authorTestingSchema={
  type:'object',
  properties:{
    verdict:{type:'string',enum:['pass','rework','blocked']},
    detail:{type:'string'}
  },
  required:['verdict','detail'],
  additionalProperties:false
}
// Legacy internal/mock and read-only selector-correction contract.
export const testingSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    },
    "expectedFailures": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "caseCount": {
            "type": "integer",
            "description": "Optional exact count of failed parameterized TRX rows; integer 1 through 1024, validated by the host."
          }
        },
        "required": [
          "name"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "verdict",
    "detail",
    "expectedFailures"
  ],
  "additionalProperties": false
}

export const reviewSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    },
    "issues": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "taskId": {
            "type": "string"
          },
          "detail": {
            "type": "string"
          }
        },
        "required": [
          "taskId",
          "detail"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "verdict",
    "detail",
    "issues"
  ],
  "additionalProperties": false
}

// DSH Desktop accepts a deliberately small JSON Schema dialect. Validate
// every stage before Planning or any write, not only when a child is launched.
// Numeric bounds and other semantic constraints belong to host validators.
export function assertDshSchema(schema,path='schema'){
  const allowed=new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title'])
  if(!schema||typeof schema!=='object'||Array.isArray(schema))throw Error('unsupported DSH output schema: '+path+' must be an object')
  for(const [key,value] of Object.entries(schema)){
    const at=path+'.'+key
    if(!allowed.has(key))throw Error('unsupported DSH output schema: '+at+' is not a supported keyword')
    if(key==='properties'){
      if(!value||typeof value!=='object'||Array.isArray(value))throw Error('unsupported DSH output schema: '+at+' must be a property map')
      for(const [name,child] of Object.entries(value))assertDshSchema(child,at+'.'+name)
    }
    if(key==='items')assertDshSchema(value,at)
    if(key==='oneOf'){
      if(!Array.isArray(value)||!value.length)throw Error('unsupported DSH output schema: '+at+' must be a nonempty array')
      value.forEach((child,i)=>assertDshSchema(child,at+'['+i+']'))
    }
    if(key==='additionalProperties'&&typeof value!=='boolean')assertDshSchema(value,at)
  }
}
export function assertEngineeringSchemas(nativeValidator){
  for(const [name,schema] of Object.entries({architecturePlanSchema,testingScopeSchema,planConfirmationSchema,compactPlanReviewSchema,compactReviewSchema,compactFinalReviewSchema,resultSchema,verificationSchema,testingSchema,authorTestingSchema,reviewSchema,frozenProposalSchema,compactFrozenProposalSchema,groundedGreenDiagnosisSchema,compactGreenDiagnosisSchema})){
    if(typeof nativeValidator==='function'){
      try{nativeValidator(schema)}catch(error){throw Error('unsupported DSH output schema: '+name+': '+String(error))}
    }else assertDshSchema(schema,name)
  }
}
