"""Deterministic synthetic graphs shared by SQL regressions and load tests."""
from knowledge.shared.semantic_contract import identifier
from knowledge.shared.util import digest

def graph():
    proof={'path':'Core/Service.cs','blob':'a'*40,'content_hash':'sha256:'+'b'*64,
           'revision':'c'*40,'line':1,'column':2}
    meta={'solution':'Pilot.slnx','configuration':'Debug','target':'net10.0',
          'evaluated':False,'complete':True,'identity':'d'*64,'revision':proof['revision'],
          'authority':'offline-roslyn-pilot','compiler':'test','gap_count':0,'gaps':[],
          'unindexed_calls':0,'projects':[],
          'components':[{'project':'Core','symbol_counts':{'method':2},'evidence':[proof]}],
          'connections':[{'from':'Core','to':'Other','kind':'calls','count':1,'evidence':proof}]}
    nodes=[{'id':i,'documentation_id':i,'name':i,'signature':i,'evidence':[proof,{**proof,'line':3}]}
           for i in ('A','B')]
    edges=[{'from':'A','to':'B','kind':'calls','evidence':proof}]
    di=[{'caller':'A','service':'B','implementation':'A','evidence':proof}]
    return meta,nodes,edges,di


def scope(meta):
    return digest([meta[k] for k in ('solution','configuration','target','evaluated')])



def large_graph(count=600,configuration="Debug"):
    meta,nodes,edges,di=graph()
    proof=nodes[0]['evidence'][0]
    meta['configuration']=configuration
    template=nodes[0];nodes=[]
    for i in range(count):
        project_path=f'P{i%100}/P.csproj'
        doc=f'M:Demo.Component{i%100}.Service{i}.Execute(System.Collections.Generic.List{{System.String}})'
        nodes.append({**template,'name':f'Node{i}','id':identifier(project_path,'net10.0',configuration,doc),
                      'documentation_id':doc,'signature':f'void Service{i}.Execute()',
                      'kind':'method','target':'net10.0','configuration':configuration,
                      'project':project_path,'evidence':[{**proof,'path':f'P{i%100}/Code{i}.cs'}]})
    edges=[{'from':n['id'],'to':nodes[(i+j)%count]['id'],'kind':'calls',
            'evidence':{**n['evidence'][0],'line':j+1}} for i,n in enumerate(nodes) for j in range(8)]
    # Duplicate pair at different coordinates, self loops, cross-project edges.
    edges.append({**edges[1],'evidence':{**edges[1]['evidence'],'line':100}})
    meta['components']=[{'project':n['project'],'symbol_counts':{'method':6},'evidence':n['evidence']} for n in nodes[:100]]
    meta['connections']=[{'from':nodes[i]['project'],'to':nodes[(i+1)%count]['project'],'kind':'calls','count':1,'evidence':nodes[i]['evidence'][0]} for i in range(100)]
    meta['connection_count']=100
    di=[{'caller':nodes[0]['id'],'name':'AddScoped','service':None,'implementation':None,'resolved':False,'evidence':nodes[0]['evidence'][0]},
        {'caller':nodes[0]['id'],'name':'AddScoped','service':nodes[1]['id'],'implementation':nodes[2]['id'],'resolved':True,'evidence':nodes[0]['evidence'][0]}]
    return meta,nodes,edges,di



def fixture_graph(count,configuration='Debug'):
    meta,nodes,edges,di=large_graph(count,configuration)
    # Dense hub deliberately crosses the per-node 100-edge boundary.
    edges.extend({'from':nodes[0]['id'],'to':n['id'],'kind':'calls','evidence':{**nodes[0]['evidence'][0],'line':500+i}} for i,n in enumerate(nodes[8:160]))
    for n in nodes[::17]:
        n['test']={'framework':'NUnit','full_name':'Demo.'+n['name'],'attributes':['Test'],'is_test':True,'is_lifecycle':False}
    return meta,nodes,edges,di


