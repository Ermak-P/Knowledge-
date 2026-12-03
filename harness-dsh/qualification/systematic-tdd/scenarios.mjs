// Known requirement/implementation pairs for native qualification. Each
// defective test fails both on the scaffold and the correct implementation;
// each repaired test still fails on the scaffold and passes on correct code.
// The independent fixture oracle is authored here, not inferred from GREEN.
const task=(id,requirement,scaffold,implementation,bad,good,property='')=>({id,requirement,scaffold,implementation,bad,good,property})
export const scenarios=[
  task('calculator','Add two signed integers; 2+3=5.',
    'public static int Run(int a, int b) => throw new System.NotImplementedException();',
    'public static int Run(int a, int b) => a+b;',
    'Assert.Equal(6, Subject.Run(2,3));',
    'Assert.Equal(5, Subject.Run(2,3));',
    'for (int a=-8;a<=8;a++) for (int b=-8;b<=8;b++) Assert.Equal(a+b,Subject.Run(a,b));'),
  task('parser','Diagnostics must contain the fragment Invalid in at least one output line.',
    'public static string[] Run(string input) => throw new System.NotImplementedException();',
    'public static string[] Run(string input) => new[] { "Invalid input: "+input };',
    'Assert.Contains("Invalid",Subject.Run("x"));',
    'Assert.Contains(Subject.Run("x"), line => line.Contains("Invalid",System.StringComparison.Ordinal));'),
  task('collections','Remove repeated values while preserving the order of first appearance.',
    'public static int[] Run(int[] values) => throw new System.NotImplementedException();',
    'public static int[] Run(int[] values) => System.Linq.Enumerable.ToArray(System.Linq.Enumerable.Distinct(values));',
    'Assert.Equal(new[] {1,3,2},Subject.Run(new[] {3,1,3,2}));',
    'Assert.Equal(new[] {3,1,2},Subject.Run(new[] {3,1,3,2}));'),
  task('json','Serialize and deserialize the same integer payload without changing the value.',
    'public static int Run(int value) => throw new System.NotImplementedException();',
    'public static int Run(int value) => System.Text.Json.JsonSerializer.Deserialize<int>(System.Text.Json.JsonSerializer.Serialize(value));',
    'Assert.Equal(43,Subject.Run(42));',
    'Assert.Equal(42,Subject.Run(42));',
    'foreach (int n in new[] {int.MinValue,-1,0,1,int.MaxValue}) Assert.Equal(n,Subject.Run(n));'),
  task('async','Negative input asynchronously raises ArgumentOutOfRangeException.',
    'public static System.Threading.Tasks.Task<int> Run(int value) => System.Threading.Tasks.Task.FromException<int>(new System.NotImplementedException());',
    'public static System.Threading.Tasks.Task<int> Run(int value) => value<0 ? System.Threading.Tasks.Task.FromException<int>(new System.ArgumentOutOfRangeException(nameof(value))) : System.Threading.Tasks.Task.FromResult(value);',
    'await Assert.ThrowsAsync<System.ArgumentException>(() => Subject.Run(-1));',
    'await Assert.ThrowsAsync<System.ArgumentOutOfRangeException>(() => Subject.Run(-1));'),
  task('multi-class','Total includes the value supplied by the newly created helper; input 4 yields 7.',
    'public static int Run(int value) => throw new System.NotImplementedException();',
    'public static int Run(int value) => value + NewlyCreated.Offset;',
    'Assert.Equal(8,Subject.Run(4));',
    'Assert.Equal(7,Subject.Run(4));')
]
// Each control violates the named requirement while preserving the API.
export const negativeControls={
  calculator:'public static int Run(int a, int b) => a-b;',
  parser:'public static string[] Run(string input) => new[] { "Accepted input: "+input };',
  collections:'public static int[] Run(int[] values) => System.Linq.Enumerable.ToArray(System.Linq.Enumerable.OrderBy(System.Linq.Enumerable.Distinct(values), v => v));',
  json:'public static int Run(int value) => System.Text.Json.JsonSerializer.Deserialize<int>(System.Text.Json.JsonSerializer.Serialize(value+1));',
  async:'public static System.Threading.Tasks.Task<int> Run(int value) => System.Threading.Tasks.Task.FromResult(value);',
  'multi-class':'public static int Run(int value) => value;'
}
export const productionSource=body=>'#if !HARNESS_DIRTY_INPUT\n#error Missing dirty MSBuild import\n#endif\nnamespace SystematicFixture; public static class Subject { '+body+' }\n'
export function testSource(s,correct){
  return 'using Xunit; using SystematicFixture; namespace SystematicQualification; public class ContractTests { [Fact] public '+(s.id==='async'?'async System.Threading.Tasks.Task':'void')+' Contract() { '+(correct?s.good:s.bad)+' } [Fact] public void Preserve() { Assert.Equal(3, NewlyCreated.Offset); } }\n'
}
export function propertySource(s){
  if(!s.property)return ''
  return 'using Xunit; using SystematicFixture; namespace SystematicQualification; public class RequirementProperties { [Fact] public void Property() { '+s.property+' } }\n'
}


// Equivalent assertions authored for the user's primary NUnit framework.
// Deliberately do not translate arbitrary model-authored xUnit source.
const nunitBodies={
  calculator:['Assert.That(Subject.Run(2,3), Is.EqualTo(6));','Assert.That(Subject.Run(2,3), Is.EqualTo(5));','for (int a=-8;a<=8;a++) for (int b=-8;b<=8;b++) Assert.That(Subject.Run(a,b), Is.EqualTo(a+b));'],
  parser:['Assert.That(Subject.Run("x"), Does.Contain("Invalid"));','Assert.That(System.Linq.Enumerable.Any(Subject.Run("x"), line => line.Contains("Invalid", System.StringComparison.Ordinal)), Is.True);',''],
  collections:['Assert.That(Subject.Run(new[] {3,1,3,2}), Is.EqualTo(new[] {1,3,2}));','Assert.That(Subject.Run(new[] {3,1,3,2}), Is.EqualTo(new[] {3,1,2}));',''],
  json:['Assert.That(Subject.Run(42), Is.EqualTo(43));','Assert.That(Subject.Run(42), Is.EqualTo(42));','foreach (int n in new[] {int.MinValue,-1,0,1,int.MaxValue}) Assert.That(Subject.Run(n), Is.EqualTo(n));'],
  async:['System.Exception? failure = null; try { await Subject.Run(-1); } catch (System.Exception error) { failure = error; } Assert.That(failure, Is.TypeOf<System.ArgumentException>());',
    'System.Exception? failure = null; try { await Subject.Run(-1); } catch (System.Exception error) { failure = error; } Assert.That(failure, Is.TypeOf<System.ArgumentOutOfRangeException>());',''],
  'multi-class':['Assert.That(Subject.Run(4), Is.EqualTo(8));','Assert.That(Subject.Run(4), Is.EqualTo(7));','']
}
export function nunitTestSource(s,correct){
  const pair=nunitBodies[s.id]
  if(!pair)throw Error('unknown NUnit scenario')
  return 'using NUnit.Framework; using SystematicFixture; namespace SystematicQualification; [TestFixture] public class ContractTests { [Test] public '+(s.id==='async'?'async System.Threading.Tasks.Task':'void')+' Contract() { '+pair[correct?1:0]+' } [Test] public void Preserve() { Assert.That(NewlyCreated.Offset, Is.EqualTo(3)); } }\n'
}
export function nunitPropertySource(s){
  const body=nunitBodies[s.id]?.[2]
  return body?'using NUnit.Framework; using SystematicFixture; namespace SystematicQualification; [TestFixture] public class RequirementProperties { [Test] public void Property() { '+body+' } }\n':''
}
