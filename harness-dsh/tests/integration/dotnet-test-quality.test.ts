import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { inspectTestSource } from '../../src/core/testing/test-quality.ts'

test('Calculator archive test quality: broad exceptions, float exactness, numeric substring and ambient culture',()=>{
  const bad=String.raw`act.Should().Throw<Exception>();
engine.Calculate(0.1, 0.2, '+').Should().Be(0.3);
output.ToString().Should().Contain("5");
var input = new StringReader("-12.5\n-1.5\n-\n");`
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',bad).map(x=>x.kind),['broad-exception','floating-equality','numeric-substring','uncontrolled-culture'])
  const good=String.raw`// act.Should().Throw<Exception>();
/* output.Should().Contain("5"); */
act.Should().Throw<DivideByZeroException>();
engine.Calculate(0.1, 0.2, '+').Should().BeApproximately(0.3, 1e-12);
engine.Calculate(9.0, 2.0, '/').Should().Be(4.5);
decimalResult.Should().Be(0.3m);
var previous = CultureInfo.CurrentCulture;
try {
  CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
  var input = new StringReader("-12.5\n-1.5\n-\n");
  resultLine.Should().Be("-11");
} finally { CultureInfo.CurrentCulture = previous; }`
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',good),[])
})

test('Calculator error assertions must reject empty console output and empty error strings',()=>{
  const bad=[
    '[TestMethod] public void Program_Run_PrintsErrorForInvalidInputAndReturnsNonZero() {',
    'var output = new StringWriter();',
    'var exitCode = Program.Run(input, output);',
    'Assert.AreNotEqual(0, exitCode);',
    'Assert.IsFalse(output.ToString().Contains("abc + 1", StringComparison.Ordinal));',
    '}',
    '[TestMethod] public void Calculate_DivisionByZeroReportsError() {',
    'Assert.IsFalse(result.IsSuccess); Assert.IsNotNull(result.Error);',
    '}'
  ].join('\n')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',bad).map(x=>x.kind),['missing-observable-error','empty-error-message'])
  const good=bad.replace('Assert.AreNotEqual(0, exitCode);','Assert.AreNotEqual(0, exitCode); StringAssert.Contains(output.ToString(), "Invalid input");').replace('Assert.IsNotNull(result.Error);','Assert.IsFalse(string.IsNullOrWhiteSpace(result.Error));')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',good),[])
  const stillWeak=bad.replace('Assert.AreNotEqual(0, exitCode);','Assert.AreNotEqual(0, exitCode); Assert.IsTrue(string.IsNullOrWhiteSpace(output.ToString()));')
  assert.ok(inspectTestSource('Tests/CalculatorTests.cs',stillWeak).some(x=>x.kind==='missing-observable-error'))
})

test('numeric string containment distinguishes exact collection membership and unknown receiver types',()=>{
  const bad=[
    'var output = new StringWriter();',
    'output.ToString().Should().Contain("4");',
    'string text = output.ToString();',
    'text.Should().Contain("-43.75");',
    'var alias = output.ToString();',
    'alias.Should().Contain("4");'
  ].join('\n')
  assert.equal(inspectTestSource('Tests/Calc.cs',bad).filter(x=>x.kind==='numeric-substring').length,3)
  const good=[
    'var output = new StringWriter();',
    'output.ToString().Split(new[] { "\\r\\n", "\\n" }, StringSplitOptions.None).Should().Contain("4");',
    'var lines = output.ToString().Split(\'\\n\');',
    'lines.Should().Contain("-43.75");',
    'string[] other = GetLines();',
    'other.Should().Contain("4");',
    'output.ToString().SplitLines().Should().Contain("4");'
  ].join('\n')
  assert.deepEqual(inspectTestSource('Tests/Calc.cs',good),[])
})

test('archive console errors cannot be validated by nonempty prompts and unrelated culture fixture',()=>{
  const source=[
    '[Test]',
    'public void Evaluate_UsesInvariantCulture() {',
    'CultureFixture culture = new();',
    'try { Evaluate(); } finally { culture.Dispose(); }',
    '}',
    '[Test]',
    'public void Run_NegativeAndDecimalInput_WritesResultToOutput() {',
    'using var input = new StringReader("-12.5\\n3.5\\n*\\n");',
    'using var output = new StringWriter();',
    'CalculatorService.Run(input, output);',
    'output.ToString().Split(new[] { "\\r\\n", "\\n" }, StringSplitOptions.None).Should().Contain("-43.75");',
    '}',
    '[Test]',
    'public void Run_InvalidNumber_WritesErrorMessage() {',
    'using var input = new StringReader("abc\\n2\\n+\\n");',
    'using var output = new StringWriter();',
    'CalculatorService.Run(input, output);',
    'string text = output.ToString();',
    'text.Should().NotBeEmpty();',
    'text.Should().NotContain("4");',
    '}',
    'private sealed class CultureFixture : IDisposable {',
    'public CultureFixture() { CultureInfo.CurrentCulture = new CultureInfo("de-DE"); }',
    'public void Dispose() { }',
    '}'
  ].join('\n')
  const issues=inspectTestSource('Tests/CalculatorServiceTests.cs',source)
  assert.deepEqual(issues.map(x=>x.kind),['uncontrolled-culture','missing-observable-error'])
  assert.deepEqual(issues.map(x=>x.scope),['Run_NegativeAndDecimalInput_WritesResultToOutput','Run_InvalidNumber_WritesErrorMessage'])
  const fixed=source.replace('using var input = new StringReader("-12.5','using var culture = new CultureFixture();\nusing var input = new StringReader("-12.5').replace('text.Should().NotBeEmpty();','text.Should().Contain("Invalid number");')
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs',fixed),[])
  const variable=fixed.replace('text.Should().Contain("Invalid number");','const string expectedError = "Invalid number"; text.Should().Contain(expectedError);')
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs',variable),[])
  const collection=fixed.replace('text.Should().Contain("Invalid number");','var lines = output.ToString().Split(\'\\n\'); Assert.That(lines, Does.Contain("Invalid number"));')
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs',collection),[])
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs','\n\n'+source).map(x=>[x.kind,x.scope]),issues.map(x=>[x.kind,x.scope]))
})

test('archive console tuple helpers cannot substitute nonempty output or parse failure for intended behavior',()=>{
  const source=[
    'private static (int ExitCode, string Output) RunCalculator(string input) { var writer = new StringWriter(); var code = Run(input, writer); return (code, writer.ToString()); }',
    '[TestMethod]',
    'public void Run_InvalidInput_ReturnsError() { var (exitCode, output) = RunCalculator("abc + 2"); Assert.AreNotEqual(0, exitCode); Assert.IsFalse(string.IsNullOrWhiteSpace(output)); }',
    '[TestMethod]',
    'public void Run_Overflow_ReturnsError() { var (exitCode, output) = RunCalculator("999999999999999999999999999999999 * 2"); Assert.AreNotEqual(0, exitCode, "Expected decimal overflow"); Assert.IsFalse(string.IsNullOrWhiteSpace(output)); }'
  ].join('\n')
  const findings=inspectTestSource('Tests/CalculatorTests.cs',source)
  assert.equal(findings.filter(x=>x.kind==='missing-observable-error').length,2)
  assert.equal(findings.filter(x=>x.kind==='overflow-tests-parsing').length,1)
  const fixed=source.replaceAll('Assert.IsFalse(string.IsNullOrWhiteSpace(output));','StringAssert.Contains(output, "Error");').replace('999999999999999999999999999999999','79228162514264337593543950335')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',fixed),[])
})

test('archive console captured line tuple cannot discard diagnostics and assert only an exit code',()=>{
  const source=[
    '[TestMethod] public void Run_NonNumericToken_ReturnsNonZero() { var (exitCode, _) = RunAndCapture("abc + 2"); Assert.AreNotEqual(0, exitCode); }',
    '[TestMethod] public void Run_EndOfInput_ReturnsNonZero() { var (exitCode, lines) = RunAndCapture("1 +"); Assert.AreNotEqual(0, exitCode); }',
    'private static (int ExitCode, string[] Lines) RunAndCapture(string input) { var writer = new StringWriter(); var exitCode = Calculator.Run(new StringReader(input), writer); var lines = writer.ToString().Split(new[] { "\r\n", "\n" }, StringSplitOptions.None); return (exitCode, lines); }'
  ].join('\n')
  assert.equal(inspectTestSource('Tests/CalculatorTests.cs',source).filter(x=>x.kind==='exit-code-only-error').length,2)
  const fixed=source.replace('exitCode, _','exitCode, lines').replaceAll('Assert.AreNotEqual(0, exitCode);','Assert.AreNotEqual(0, exitCode); CollectionAssert.Contains(lines, "Error");')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',fixed),[])
})


test('console error fragment membership and nonblank prompt snapshots are detected before RED',()=>{
  const source=`[Test]
public void Run_InvalidSecondOperand_WritesErrorMessage()
{
  var output = new StringWriter();
  Run(new StringReader("1\nbad"), output);
  var lines = output.ToString().Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
  lines.Should().Contain("Invalid");
}
[Test]
public void Run_PromptIsWrittenBeforeEachRead()
{
  var writer = new StringWriter();
  var input = new PromptOrderingReader("1\n2\n+\n", writer);
  Run(input, writer);
  input.Snapshots.Should().HaveCount(3);
  input.Snapshots[0].Should().NotBeNullOrWhiteSpace();
  input.Snapshots[1].Should().NotBeNullOrWhiteSpace();
  input.Snapshots[2].Should().NotBeNullOrWhiteSpace();
}`
  const issues=inspectTestSource('Tests/Calc.cs',source)
  assert.deepEqual(issues.map(x=>x.kind),['error-line-membership','prompt-snapshots-nonblank'])
  const fixed=source.replace('lines.Should().Contain("Invalid");','lines.Should().Contain(line => line.Contains("Invalid input", StringComparison.OrdinalIgnoreCase));')
    .replace('input.Snapshots[0].Should().NotBeNullOrWhiteSpace();','input.Snapshots[0].Should().Contain("First number:").And.NotContain("Second number:");')
    .replace('input.Snapshots[1].Should().NotBeNullOrWhiteSpace();','input.Snapshots[1].Should().Contain("Second number:").And.NotContain("Operation:");')
    .replace('input.Snapshots[2].Should().NotBeNullOrWhiteSpace();','input.Snapshots[2].Should().Contain("Operation:");')
  assert.deepEqual(inspectTestSource('Tests/Calc.cs',fixed),[])
  assert.deepEqual(inspectTestSource('Tests/Calc.cs',source.replace('lines.Should().Contain("Invalid");','lines.Should().Contain("Invalid input: a decimal number is expected.");')).map(x=>x.kind),['prompt-snapshots-nonblank'])
})


// Native archive 2026-12-01: the xUnit adapter emitted one Error RunInfo
// for an actual failed test, while all infrastructure counters were zero.
test('exact arithmetic oracle catches the December 3 frozen console test before RED',()=>{
  const task={criteria:[{desc:'CalculatorEngine supports +, -, *, / with correct arithmetic results'}]}
  const source=String.raw`
    [Test]
    public void Run_WithValidNegativeAndDecimalInput_WritesCorrectResult()
    {
        var input = new StringReader("-12.5\n0.5\n*\n");
        var output = new StringWriter();
        var exitCode = Program.Run(input, output);
        exitCode.Should().Be(0);
        var lines = output.ToString().Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
        lines.Should().Contain("-25");
    }
  `
  const findings=src=>inspectTestSource('Tests/CalculatorEngineTests.cs',src,task).filter(x=>x.kind==='incorrect-arithmetic-oracle')
  assert.equal(findings(source).length,1)
  assert.match(findings(source)[0].detail,/-12\.5 \* 0\.5 = -25\/4, not -25/)
  assert.equal(findings(source)[0].scope,'Run_WithValidNegativeAndDecimalInput_WritesCorrectResult')
  assert.equal(findings(source.replace('Contain("-25")','Contain("-6.25")')).length,0)
  assert.equal(findings(source.replace('Contain("-25")','Contain("Result: -6.25")')).length,0)
  assert.equal(findings(source.replace('Contain("-25")','Contain("Result: -25")')).length,1)
  assert.equal(findings(source.replace('-12.5\\n0.5\\n*','0.1\\n0.2\\n+')).length,0)
  assert.equal(findings(source.replace('-12.5\\n0.5\\n*','1\\n3\\n/')).length,0)
  assert.equal(findings(source.replace('-12.5\\n0.5\\n*','1\\n0\\n/')).length,0)
  assert.equal(findings(source.replace('Program.Run(input, output)','Custom.Run(input, output)').replace('var lines =','output.WriteLine("override");\n        var lines =')).length,0)
  assert.equal(inspectTestSource('Tests/Other.cs',source).some(x=>x.kind==='incorrect-arithmetic-oracle'),false)
  for(const contract of [{criteria:[{desc:'Division-by-zero handling'}]},{...task,objective:'Display the rounded result'},{criteria:[...task.criteria,{desc:'Limit precision to 1 decimal place'}]}])assert.equal(inspectTestSource('Tests/Other.cs',source,contract).some(x=>x.kind==='incorrect-arithmetic-oracle'),false)
})


test('December 4 regression: MSTest NUnit dialect, one-line expressions and required label are rejected before RED',()=>{
  const task={objective:'Calculator with two decimal operands (MSTest); prompt-before-read ordering; result formatting may be any equivalent decimal representation',criteria:[],testFramework:'mstest'}
  const source=String.raw`using Microsoft.VisualStudio.TestTools.UnitTesting;
class T {
  private static decimal ParseResultLine(string output) { return decimal.Parse(output.Split('\n').First(line => line.StartsWith("Result:")).Substring(7)); }
  [TestMethod]
  public void Run_Adds_Two_Decimals() {
    var reader = new StringReader("1.5 + 2.25");
    var output = new StringWriter();
    App.Run(reader, output);
    Assert.That(ParseResultLine(output.ToString()), Is.EqualTo(3.75m));
  }
}`
  const kinds=inspectTestSource('Tests/T.cs',source,task).map(x=>x.kind)
  for(const kind of ['foreign-assertion-api','wrong-console-input-protocol','overconstrained-result-format'])assert.ok(kinds.includes(kind),kind)
  const good=source.replace('1.5 + 2.25','1.5\\n+\\n2.25').replace('Assert.That(ParseResultLine(output.ToString()), Is.EqualTo(3.75m))','Assert.AreEqual(3.75m, ParseResultLine(output.ToString()))').replace('.First(line => line.StartsWith("Result:")).Substring(7)','.Last()')
  assert.ok(!inspectTestSource('Tests/T.cs',good,task).some(x=>['foreign-assertion-api','wrong-console-input-protocol','overconstrained-result-format'].includes(x.kind)))
})


test('culture-pinning helper is recognized without rediscovery or inlining',()=>{
  const source=String.raw`class T {
  private static void Execute(string input, out int exitCode, out string output) {
    var original = CultureInfo.CurrentCulture;
    try {
      CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
      var reader = new StringReader(input);
      var writer = new StringWriter();
      exitCode = App.Run(reader, writer);
      output = writer.ToString();
    }
    finally { CultureInfo.CurrentCulture = original; }
  }
  [TestMethod]
  public void Run_Adds_Two_Decimals() {
    Execute("1.5 + 2.25", out var exitCode, out var output);
    Assert.AreEqual(0, exitCode);
  }
}`
  const task={objective:'two decimal operands; prompt-before-read ordering',criteria:[]}
  const findings=inspectTestSource('Tests/T.cs',source,task)
  assert.ok(findings.some(x=>x.kind==='wrong-console-input-protocol'))
  assert.ok(!findings.some(x=>x.kind==='uncontrolled-culture'))
})


test('separate console prompts preserve invalid operand, division by zero and EOF positions',()=>{
  const task={objective:'Console calculator',requirements:[{quote:'two decimal operands; prompt-before-read ordering',description:'Read each operand on separate input lines'}],criteria:[]}
  const source=String.raw`class T {
  [TestMethod]
  public void Run_Reports_Error_When_Second_Operand_Is_Invalid() {
    var reader = new StringReader("1 + abc");
  }
  [TestMethod]
  public void Run_Reports_Error_When_Dividing_By_Zero() {
    var reader = new StringReader("1 / 0");
  }
  [TestMethod]
  public void Run_Handles_End_Of_Input_At_Second_Operand_Prompt() {
    var reader = new StringReader("1 +");
  }
}`
  const findings=s=>inspectTestSource('Tests/T.cs',s,task).filter(x=>x.kind==='wrong-console-input-protocol')
  assert.equal(findings(source).length,3)
  assert.equal(findings(source.replace('1 + abc','1\\n+\\nabc').replace('1 / 0','1\\n/\\n0').replace('1 +','1\\n+')).length,0)
  assert.equal(inspectTestSource('Tests/T.cs',source,{objective:'Read a single expression on one input line',criteria:[]}).filter(x=>x.kind==='wrong-console-input-protocol').length,0)
})

test('December archive: numeric parameter and parse predicate cannot weaken oracle',()=>{
  const task={objective:'Compare the numeric result in the returned message',criteria:[]}
  const bad=`[TestCase(5)]
public void Numeric(decimal expected) {
  var (success, message) = Calculator.Operate(2, 3);
  message.Should().Contain(expected.ToString(CultureInfo.InvariantCulture));
  var resultLine = output.ToString().Split('x').Last(line => line.Trim().Length > 0);
  resultLine.Should().Contain("5");
  resultLine.Split(' ').Should().Contain(token => decimal.TryParse(token, out _));
}`
  const issues=inspectTestSource('Tests/CalculatorTests.cs',bad,task)
  assert.equal(issues.filter(x=>x.kind==='numeric-substring').length,2)
  assert.equal(issues.filter(x=>x.kind==='numeric-parse-predicate').length,1)
  const good=`[TestCase(5)]
public void Numeric(decimal expected) {
  var (success, message) = Calculator.Operate(2, 3);
  decimal.Parse(message, CultureInfo.InvariantCulture).Should().Be(expected);
  var lines = output.ToString().Split('x');
  lines.Should().Contain(expected.ToString(CultureInfo.InvariantCulture));
}`
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',good,task).filter(x=>x.kind==='numeric-substring'||x.kind==='numeric-parse-predicate'),[])
})


test('numeric string TestCase parameters in captured writer output require value comparison',()=>{
 const source="[TestCase(\"2\", \"3\", \"+\", \"5\")]\n[TestCase(\"4\", \"5\", \"*\", \"20\")]\npublic void ConsoleResult(string first, string second, string operation, string expected)\n{\n    using var output = new StringWriter();\n    Program.Run(new StringReader(first), output);\n    string text = output.ToString();\n    text.Should().Contain(expected);\n}"
 const task={objective:'Display arithmetic result in console',testFramework:'nunit'}
 assert.equal(inspectTestSource('Tests/Console.cs',source,task).filter(x=>x.kind==='numeric-substring').length,1)
 assert.equal(inspectTestSource('Tests/Console.cs',source.replace('text.Should().Contain(expected);','decimal.Parse(text).Should().Be(decimal.Parse(expected));'),task).filter(x=>x.kind==='numeric-substring').length,0)
 assert.equal(inspectTestSource('Tests/Console.cs',source.replace('"20"','"twenty"'),task).filter(x=>x.kind==='numeric-substring').length,0)
})
