import {execFileSync} from 'node:child_process'
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {copyOfflineDotnetFixture} from './offline-dotnet.ts'
import {nunitVersions} from './nunit-offline.ts'

export const orderSolution='Acceptance.sln'
const unimplemented='throw new System.NotImplementedException()'
const names=['Catalog','Pricing','Validation','Persistence','OrderCli']
const definitions=[
  {
    name:'Catalog',
    requirement:'Store order name, unit price and quantity in an immutable model with trimmed display names.',
    declaration:'public record Order(string Name, decimal UnitPrice, int Quantity)',
    method:'public string DisplayName()',
    body:'Name.Trim()',
    check:'Assert.That(new Order(" widget ", 10m, 3).DisplayName(), Is.EqualTo("widget"));'
  },
  {
    name:'Pricing',
    requirement:'Give orders of at least three items a 10% discount.',
    declaration:'public static class Pricing',
    method:'public static decimal Total(Order order)',
    body:'order.UnitPrice * order.Quantity * (order.Quantity >= 3 ? 0.9m : 1m)',
    check:'Assert.That(Pricing.Total(new Order("widget", 10m, 3)), Is.EqualTo(27m));'
  },
  {
    name:'Validation',
    requirement:'Reject blank names, non-positive prices or quantities, and orders totaling over 1000.',
    declaration:'public static class Validation',
    method:'public static bool IsValid(Order order)',
    body:'order.DisplayName().Length > 0 && order.UnitPrice > 0 && order.Quantity > 0 && Pricing.Total(order) <= 1000m',
    check:'Assert.That(Validation.IsValid(new Order("widget", 2000m, 1)), Is.False);'
  },
  {
    name:'Persistence',
    requirement:'Serialize valid orders to JSON with the name, unit price, quantity and total.',
    declaration:'public static class Persistence',
    method:'public static bool TryWrite(Order order, System.IO.TextWriter output)',
    body:'Write(order, output)',
    helpers:'private static bool Write(Order order, System.IO.TextWriter output) { if (!Validation.IsValid(order)) return false; output.WriteLine(System.Text.Json.JsonSerializer.Serialize(new { name = order.DisplayName(), unitPrice = order.UnitPrice, quantity = order.Quantity, total = Pricing.Total(order) })); return true; }',
    check:'using var output = new System.IO.StringWriter(); Assert.That(Persistence.TryWrite(new Order("widget", 10m, 3), output), Is.True); using var document = System.Text.Json.JsonDocument.Parse(output.ToString()); Assert.That(document.RootElement.GetProperty("total").GetDecimal(), Is.EqualTo(27m));'
  },
  {
    name:'OrderCli',
    requirement:'Read NAME|UNIT-PRICE|QUANTITY on stdin and print the JSON order or Invalid order.',
    declaration:'public static class Program',
    method:'public static int Run(System.IO.TextReader input, System.IO.TextWriter output)',
    body:'ReadOrder(input, output)',
    entry:'public static int Main(string[] args) => Run(System.Console.In, System.Console.Out);',
    helpers:'private static int ReadOrder(System.IO.TextReader input, System.IO.TextWriter output) { var fields = input.ReadLine()?.Split(\'|\'); var culture = System.Globalization.CultureInfo.InvariantCulture; if (fields?.Length == 3 && decimal.TryParse(fields[1], System.Globalization.NumberStyles.Number, culture, out var price) && int.TryParse(fields[2], System.Globalization.NumberStyles.Integer, culture, out var quantity) && Persistence.TryWrite(new Order(fields[0], price, quantity), output)) return 0; output.WriteLine("Invalid order"); return 1; }',
    check:'using var input = new System.IO.StringReader("widget|10|3"); using var output = new System.IO.StringWriter(); Assert.That(Program.Run(input, output), Is.Zero); using var document = System.Text.Json.JsonDocument.Parse(output.ToString()); Assert.That(document.RootElement.GetProperty("total").GetDecimal(), Is.EqualTo(27m));'
  }
]
const reference=(name)=>'<ProjectReference Include="../'+name+'/'+name+'.csproj" />'
const project=(kind,settings,items='')=>'<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>'+kind+'</OutputType>'+settings+'</PropertyGroup>\n  <ItemGroup>'+items+'</ItemGroup>\n</Project>\n'
const testPackages=Object.entries(nunitVersions).map(([name,version])=>'<PackageReference Include="'+name+'" Version="['+version+']" />').join('')
export const orderTasks=definitions.map(({name,requirement,declaration,method,body,entry='',helpers='',check},i)=>{
  const source=name+'/'+(name==='OrderCli'?'Program':name)+'.cs',production=name+'/'+name+'.csproj'
  const testDir=name+'Tests',testSource=testDir+'/'+testDir+'.cs',testTarget=testDir+'/'+testDir+'.csproj'
  const render=(expression,extra='')=>'namespace Orders;\n'+declaration+'\n{\n    '+method+' => '+expression+';\n    '+entry+'\n    '+extra+'\n}\n'
  return {
    id:'task-'+(i+1),name,requirement,source,production,testSource,testTarget,
    stub:render(unimplemented),implementation:render(body,helpers),
    productionProject:project(entry?'Exe':'Library','',i?reference(names[i-1]):''),
    testProject:project('Library','<IsTestProject>true</IsTestProject>',reference(name)+testPackages),
    tests:'using NUnit.Framework;\nnamespace Orders;\npublic class '+testDir+'\n{\n    [Test]\n    public void RequiredBehavior() { '+check+' }\n}\n'
  }
})
export const dependentOrderRequest=orderTasks.map(task=>task.requirement).join('\n')

export function prepareDependentOrder(root){
  // Keep the established offline package configuration and solution peer
  // mappings. The new task projects will be registered by Harness.
  copyOfflineDotnetFixture(root)
  const props=join(root,'Directory.Build.props')
  writeFileSync(props,readFileSync(props,'utf8').replace('<RestoreLockedMode>true</RestoreLockedMode>','<RestoreLockedMode>false</RestoreLockedMode>').replace('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>','<RestorePackagesWithLockFile>false</RestorePackagesWithLockFile>'))
  for(const task of orderTasks){
    mkdirSync(join(root,task.name))
    mkdirSync(join(root,task.name+'Tests'))
  }
  execFileSync('git',['init','-q'],{cwd:root})
}
