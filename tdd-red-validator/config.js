import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const configFile = '.tdd-red-validator.json';

export function sessionRoot(ctx, exec) {
  // Match tdd-enforcer 0.7's root selection, except that an unknown session
  // is rejected instead of silently running a build in the host's cwd.
  const agent = exec.agent;
  const direct = agent?.session?.header?.cwd;
  const id = agent?.id ?? agent?.sessionId;
  const cwd = typeof direct === 'string' && direct ? direct :
    typeof id === 'string' && id ? ctx.sessions.get(id)?.header?.cwd : undefined;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw Error('Cannot resolve the absolute session workspace.');
  const root = realpathSync(cwd);
  if (!statSync(root).isDirectory()) throw Error('Session workspace is not a directory.');
  return root;
}

function inside(root, file) {
  const rel = relative(root, file);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function localFile(root, path) {
  const file = realpathSync(resolve(root, path));
  if (!inside(root, file) || !statSync(file).isFile()) throw Error('Expected a file inside the workspace: ' + path);
  return file;
}

function json(root, file) {
  const body = readFileSync(localFile(root, file), 'utf8');
  return { body, value: JSON.parse(body.replace(/^\uFEFF/, '')) };
}

function strings(value, name, optional = false) {
  if (optional && value === undefined) return [];
  if (!Array.isArray(value) || (!optional && !value.length) ||
      value.some(x => typeof x !== 'string' || !x.trim() || x !== x.trim() || /[\r\n\0]/.test(x)) ||
      new Set(value).size !== value.length) throw Error(name + ' must contain unique nonempty strings.');
  return value;
}

function relativePath(path, suffix) {
  // A deliberately small path grammar, portable through both argv and the
  // upstream shell command (no expansion characters, traversal or options).
  if (typeof path !== 'string' || !path.endsWith(suffix) ||
      !/^[\w. -]+(?:\/[\w. -]+)*$/.test(path) ||
      path.split('/').some(x => x === '.' || x === '..' || x.startsWith('-') || x.trim() !== x))
    throw Error('Expected a workspace-relative ' + suffix + ' path using forward slashes.');
  return path;
}

export function readContract(root) {
  const state = json(root, '.tdd/state.json');
  if (typeof state.value?.enabled !== 'boolean' || !['red', 'green'].includes(state.value?.current))
    throw Error('Invalid .tdd/state.json; enable or repair tdd-enforcer before advancing.');
  // A disabled enforcer already denies this transition. Do not execute code.
  if (!state.value.enabled) return { enabled: false };
  const rules = json(root, '.tdd/rules.json');
  let config;
  try { config = json(root, configFile); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    throw Error('Create ' + configFile + ' in the project root with testProject, framework, expectedTests, testFiles and optional productionFiles. See the plugin README.');
  }
  const c = config.value;
  const project = relativePath(c?.testProject, '.csproj');
  const projectFile = localFile(root, project);
  const framework = c.framework;
  if (typeof framework !== 'string' || !/^net\d+\.\d+(?:-[a-zA-Z0-9.]+)?$/.test(framework))
    throw Error('Specify one VSTest target framework, e.g. net10.0.');
  const configuration = c.configuration ?? 'Debug';
  if (!['Debug', 'Release'].includes(configuration)) throw Error('configuration must be Debug or Release.');
  const expectedTests = strings(c.expectedTests, 'expectedTests');
  const paths = (value, name, optional) => strings(value, name, optional).map(p => localFile(root, relativePath(p, '.cs')));
  const testFiles = paths(c.testFiles, 'testFiles');
  const productionFiles = paths(c.productionFiles, 'productionFiles', true);
  if (productionFiles.some(p => testFiles.includes(p))) throw Error('Test and production files must be disjoint.');
  const args = [project, '--configuration', configuration, '--framework', framework, '--disable-build-servers'];
  const command = 'dotnet test "' + project + '" ' + args.slice(1).join(' ');
  if (!Array.isArray(rules.value?.testCommands) || rules.value.testCommands.length !== 1 ||
      rules.value.testCommands[0] !== command)
    throw Error('Configure exactly one matching VSTest testCommands entry in .tdd/rules.json: ' + command);
  const timeoutSeconds = rules.value.timeoutSeconds ?? 120;
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600)
    throw Error('timeoutSeconds must be an integer from 1 to 3600.');
  const hash = createHash('sha256');
  hash.update(JSON.stringify([state.body, rules.body, config.body]));
  for (const file of [projectFile, ...testFiles, ...productionFiles]) {
    hash.update(JSON.stringify([file, createHash('sha256').update(readFileSync(file)).digest('hex')]));
  }
  return {
    enabled: true, phase: state.value.current, args, expectedTests, testFiles, productionFiles,
    timeoutMs: timeoutSeconds * 1000, stamp: hash.digest('hex')
  };
}
