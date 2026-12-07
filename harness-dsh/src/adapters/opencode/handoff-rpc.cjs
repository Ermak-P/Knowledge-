// One contract for server and GUI. No filesystem access or mutation methods.
function createHandoffRpc(Rpc){
  return Rpc.define({id:'harness-handoffs',methods:{snapshot:{
    input:{type:'object',properties:{sessionID:{type:'string'},runID:{type:'string'}},required:['sessionID'],additionalProperties:false},
    output:{type:'object',properties:{json:{type:'string'}},required:['json'],additionalProperties:false}
  }}})
}
module.exports={createHandoffRpc}
