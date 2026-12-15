// tools/move-code-between-trees/read-data/imports.mjs
//
// The modules a source file asks for, where each one is, and how to say the same request from somewhere else. Pure
// text work: the caller reads files and hands in their text and a way to ask whether a path exists.
import { posix } from 'node:path';
import { parse } from '@babel/parser';

const CODE = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts)$/;
export const isCode = path => CODE.test(path);

// Every module request in the text, with where its specifier sits: static imports and re-exports, imports for effect,
// dynamic imports of a literal, require of a literal, `import.meta.resolve('<literal>')`, and
// `new URL('<relative>', import.meta.url)`. Each is
// { specifier, start, end, how }, start and end bounding the specifier's characters inside its quotes.
// Babel owns source syntax and offsets: text in a comment, string, template quasi or regular expression is never
// executable import syntax. Template expressions are executable and remain traversed. The parser accepts the same
// JS/TS/JSX families as isCode; a valid TypeScript angle assertion uses its non-JSX grammar. Invalid source throws,
// rather than silently presenting an unparsed file as having no requests.
function parseSource(text) {
  const options = { sourceType: 'unambiguous', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
    createImportExpressions: true, plugins: ['typescript', 'jsx', 'decorators-legacy', 'deprecatedImportAssert'] };
  try { return parse(text, options); }
  catch (error) {
    try { return parse(text, { ...options, plugins: options.plugins.filter(plugin => plugin !== 'jsx') }); }
    catch { throw error; }
  }
}

export function requestsIn(text, { runtimeOnly = false, includeComputed = false } = {}) {
  const ast = parseSource(text);
  const found = [];
  const literal = node => node?.type === 'StringLiteral' ? node.value
    : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : null;
  const add = (node, value, how) => {
    const specifier = literal(value);
    if (typeof specifier !== 'string') {
      // Only actual module loading expressions are deferred, not URL construction or resolve-only queries.
      if (includeComputed && value && ['dynamic', 'require'].includes(how))
        found.push({ specifier: null, start: value.start, end: value.end, how, whole: [node.start, node.end] });
      return;
    }
    // Nor with a template placeholder: such a match is text a template fills at run time (from '${root}parts/x'), a
    // request of the page being built, not of this file.
    if (specifier.startsWith('${')) return;
    found.push({ specifier, start: value.start + 1, end: value.end - 1, how, whole: [node.start, node.end] });
  };
  const metaUrl = node => node?.type === 'MemberExpression' && !node.computed && node.property?.name === 'url'
    && node.object?.type === 'MetaProperty' && node.object.meta?.name === 'import' && node.object.property?.name === 'meta';
  const pending = [ast.program];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'ImportDeclaration') {
      const typeOnly = node.importKind === 'type' || (node.specifiers.length > 0 &&
        node.specifiers.every(specifier => specifier.importKind === 'type'));
      if (!runtimeOnly || !typeOnly) add(node, node.source, node.specifiers.length ? 'static' : 'effect');
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const typeOnly = node.exportKind === 'type' || (node.specifiers?.length > 0 &&
        node.specifiers.every(specifier => specifier.exportKind === 'type'));
      if (!runtimeOnly || !typeOnly) add(node, node.source, 'static');
    }
    else if (node.type === 'ImportExpression') add(node, node.source, 'dynamic');
    else if ((node.type === 'CallExpression' || node.type === 'OptionalCallExpression')
      && node.callee?.type === 'Identifier' && node.callee.name === 'require' && node.arguments.length === 1) add(node, node.arguments[0], 'require');
    else if (node.type === 'TSExternalModuleReference') add(node, node.expression, 'require');
    else if ((node.type === 'CallExpression' || node.type === 'OptionalCallExpression') && node.arguments.length === 1
      && node.callee?.type === 'MemberExpression' && !node.callee.computed && node.callee.property?.name === 'resolve'
      && node.callee.object?.type === 'MetaProperty' && node.callee.object.meta?.name === 'import' && node.callee.object.property?.name === 'meta') add(node, node.arguments[0], 'resolve');
    else if (!runtimeOnly && node.type === 'TSImportType') add(node, node.argument, 'dynamic');
    else if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'URL'
      && node.arguments.length === 2 && metaUrl(node.arguments[1]) && isRelative(literal(node.arguments[0]) ?? '')) add(node, node.arguments[0], 'url');
    for (const [key, value] of Object.entries(node)) {
      if (['loc', 'extra', 'comments', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)) continue;
      if (Array.isArray(value)) pending.push(...value);
      else if (value && typeof value === 'object') pending.push(value);
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

export const isRelative = specifier => specifier.startsWith('./') || specifier.startsWith('../');

// The tree path a relative request names, trying the endings a bundler tries when none is written.
export function resolveRequest(fromPath, specifier, exists) {
  if (!isRelative(specifier)) return null;
  const bare = specifier.split(/[?#]/)[0];
  const base = posix.normalize(posix.join(posix.dirname(fromPath), bare));
  if (base.startsWith('../')) return null;
  const tries = [base, ...['.mjs', '.js', '.ts', '.tsx', '.jsx', '.json', '.cjs'].map(end => base + end),
    ...['index.mjs', 'index.js', 'index.ts', 'index.tsx'].map(name => posix.join(base, name))];
  if (/\.js$/.test(base)) tries.push(base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'));
  return tries.find(path => exists(path)) ?? null;
}

// How a file at `fromPath` asks for the file at `toPath`, written the way the original request was written: when the
// original left out the ending (or wrote .js for a .ts file), so does the new one.
export function requestFor(fromPath, toPath, originalSpecifier, originalTarget) {
  let relative = posix.relative(posix.dirname(fromPath), toPath);
  if (!relative.startsWith('.')) relative = `./${relative}`;
  const writtenEnd = posix.extname(originalSpecifier.split(/[?#]/)[0]);
  const targetEnd = posix.extname(originalTarget);
  const suffix = originalSpecifier.slice(originalSpecifier.split(/[?#]/)[0].length);
  if (/\/index\.[a-z]+$/.test(originalTarget) && !/index(\.[a-z]+)?$/.test(originalSpecifier.split(/[?#]/)[0])) {
    return relative.replace(/\/index\.[a-z]+$/, '') + suffix;
  }
  if (writtenEnd === targetEnd) return relative + suffix;
  if (!writtenEnd || !['.mjs', '.js', '.ts', '.tsx', '.jsx', '.json', '.cjs'].includes(writtenEnd)) return relative.slice(0, -targetEnd.length) + suffix;
  return relative.slice(0, -targetEnd.length) + writtenEnd + suffix;
}

// The text with each listed specifier replaced: [{ start, end, specifier }]. Every other byte stays.
export function replaceRequests(text, changes) {
  let out = '';
  let at = 0;
  for (const change of [...changes].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, change.start) + change.specifier;
    at = change.end;
  }
  return out + text.slice(at);
}

// A tree's own import names (`imports` in its package.json, such as `#name` or `#folder/*`): the path each names.
export function aliasesOf(manifest) {
  const map = Object.entries(manifest?.imports ?? {}).map(([key, value]) => [key, typeof value === 'string' ? value : value?.import ?? value?.default]).filter(([, value]) => typeof value === 'string');
  return specifier => {
    if (!specifier.startsWith('#')) return null;
    for (const [key, value] of map) {
      if (!key.includes('*')) { if (key === specifier) return posix.normalize(value); continue; }
      const [head, tail] = key.split('*');
      if (specifier.startsWith(head) && specifier.endsWith(tail) && specifier.length >= head.length + tail.length) {
        return posix.normalize(value.replace('*', specifier.slice(head.length, specifier.length - tail.length)));
      }
    }
    return null;
  };
}

// The tree path a request names: a relative path, or one of the tree's own import names.
export function targetOf(fromPath, specifier, exists, alias) {
  if (isRelative(specifier)) return resolveRequest(fromPath, specifier, exists);
  const named = alias?.(specifier);
  if (!named) return null;
  return resolveRequest('_', `./${named}`, exists);
}

// Executable references are evidence of what source code asks for, not permission to fetch or execute it.
// Keep these in the same source parser as module requests. Only statically bound child_process imports are
// recognized here; a computed executable, shell command, or ambiguous binding is a deferred request,
// not a guessed pin. The runtime must still enforce the source's admitted program and capability ceilings.
// This is a deliberately conservative JS/TS adapter, not a claim that every possible process request is statically known.
const CHILD_APIS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const CHILD_MODULES = new Set(['node:child_process', 'child_process']);
const literalText = node => node?.type === 'StringLiteral' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : null;

// A literal name in an explicitly guarded branch is evidence, not an eager requirement.
function conditionalEdge(node, key) {
  // Loading a module evaluates its top-level statements, not the bodies or
  // default parameters of every function it happens to define. Without proof
  // of a call, keep these references deferred; an imported unused export must
  // not grant a companion program. The mediated runtime owns actual calls.
  return ((/Function|Method/.test(node.type)) && (key === 'body' || key === 'params')) ||
    (['ClassProperty', 'ClassPrivateProperty', 'ClassAccessorProperty'].includes(node.type) && !node.static && key === 'value') ||
    ((node.type === 'IfStatement' || node.type === 'ConditionalExpression') &&
      (key === 'consequent' || key === 'alternate')) ||
    (node.type === 'LogicalExpression' && key === 'right') ||
    // Destructuring defaults run only when the input value is undefined.
    (node.type === 'AssignmentPattern' && key === 'right') ||
    (node.type === 'AssignmentExpression' && ['&&=', '||=', '??='].includes(node.operator) && key === 'right') ||
    // A prior matching case skips later case expressions; a break in a do-while
    // body can skip its condition. Preserve those references for actual execution.
    (node.type === 'SwitchCase' && (key === 'test' || key === 'consequent')) ||
    (node.type === 'DoWhileStatement' && key === 'test') ||
    // A caught failure may be the intended fallback (including a missing executable).
    // Eager admission would prevent the source from ever entering that handler.
    (node.type === 'TryStatement' && key === 'block' && node.handler != null) ||
    (node.type === 'CatchClause' && key === 'body') ||
    // A for-in/of assignment target (including its computed key) runs only
    // for an actual iteration. An empty iterable must not need its executable.
    (['ForInStatement', 'ForOfStatement'].includes(node.type) && key === 'left') ||
    (['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'].includes(node.type) &&
      (key === 'body' || key === 'update')) ||
    (['OptionalCallExpression', 'OptionalMemberExpression'].includes(node.type) && key !== 'object' && key !== 'callee');
}
function walkNodes(root, visit) {
  const pending = [{ node: root, conditional: false }];
  while (pending.length) {
    const { node, conditional } = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (typeof node.type === 'string') visit(node, conditional);
    for (const [key, value] of Object.entries(node)) {
      if (['loc', 'extra', 'comments', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)) continue;
      const guarded = conditional || conditionalEdge(node, key);
      if (Array.isArray(value)) pending.push(...value.map(child => ({ node: child, conditional: guarded })));
      else if (value && typeof value === 'object') pending.push({ node: value, conditional: guarded });
    }
  }
}

function bindingNames(pattern, names) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') names.add(pattern.name);
  else if (pattern.type === 'RestElement') bindingNames(pattern.argument, names);
  else if (pattern.type === 'AssignmentPattern') bindingNames(pattern.left, names);
  else if (pattern.type === 'ObjectPattern') {
    for (const field of pattern.properties) bindingNames(field.type === 'RestElement' ? field.argument : field.value, names);
  } else if (pattern.type === 'ArrayPattern') {
    for (const element of pattern.elements) bindingNames(element, names);
  } else if (pattern.type === 'TSParameterProperty') bindingNames(pattern.parameter, names);
}

/** Each directly recognized external-process request, by its source position. Literal executable names
 *  are separate from deferred expressions and shell strings. A shadowed import is conservatively
 *  deferred in the entire file rather than misidentifying a local function as an executable request. */
export function programRequestsIn(text, { commonJS = false } = {}) {
  const { program } = parseSource(text);
  const imports = new Map();
  const namespaces = new Set();
  // Only an explicitly CommonJS entry can rely on the module wrapper's require.
  // An ESM createRequire, a caller-provided require, or a computed module is not proof.
  const requireCall = node => commonJS && program.sourceType === 'script'
    && node?.type === 'CallExpression' && node.callee?.type === 'Identifier'
    && node.callee.name === 'require' && node.arguments.length === 1
    && CHILD_MODULES.has(literalText(node.arguments[0]));
  const commonBindings = new Map();
  const commonDeclarations = new Set();
  if (commonJS && program.sourceType === 'script') {
    for (const statement of program.body) {
      if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
      for (const declaration of statement.declarations) {
        const { id, init } = declaration;
        if (id.type === 'ObjectPattern' && requireCall(init)) {
          // Reject rest/default/nested bindings: only an exact named property proves the request.
          if (id.properties.some(prop => prop.type !== 'ObjectProperty' || prop.computed || prop.value.type !== 'Identifier')) continue;
          for (const prop of id.properties) {
            const api = prop.key.name ?? prop.key.value;
            if (CHILD_APIS.has(api)) commonBindings.set(prop.value.name, api);
          }
          commonDeclarations.add(declaration);
        } else if (id.type === 'Identifier' && init?.type === 'MemberExpression' && requireCall(init.object)) {
          const api = init.computed ? literalText(init.property) : init.property?.name;
          if (CHILD_APIS.has(api)) {
            commonBindings.set(id.name, api);
            commonDeclarations.add(declaration);
          }
        }
      }
    }
  }
  for (const node of program.body) {
    if (node.type !== 'ImportDeclaration' || node.importKind === 'type' || !CHILD_MODULES.has(node.source.value)) continue;
    for (const specifier of node.specifiers) {
      if (specifier.importKind === 'type') continue;
      if (specifier.type === 'ImportSpecifier') {
        const name = specifier.imported.name ?? specifier.imported.value;
        if (CHILD_APIS.has(name)) imports.set(specifier.local.name, name);
      } else if (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier') {
        namespaces.add(specifier.local.name);
      }
    }
  }
  const shadowed = new Set();
  // Default child_process exports are mutable objects. A write through a
  // namespace binding is not proof that a later member call is the native API.
  // Treat a direct write/delete of any property (including computed keys)
  // conservatively for the entire binding, just like a rebound identifier.
  function mutatedNamespace(target) {
    if (!target) return;
    if (target.type === 'MemberExpression' || target.type === 'OptionalMemberExpression') {
      if (target.object?.type === 'Identifier' && namespaces.has(target.object.name)) shadowed.add(target.object.name);
    } else if (target.type === 'ObjectPattern') {
      for (const property of target.properties) mutatedNamespace(property.type === 'RestElement' ? property.argument : property.value);
    } else if (target.type === 'ArrayPattern') {
      for (const item of target.elements) mutatedNamespace(item);
    } else if (target.type === 'AssignmentPattern') mutatedNamespace(target.left);
    else if (target.type === 'RestElement') mutatedNamespace(target.argument);
  }
  walkNodes(program, node => {
    if (node.type === 'VariableDeclarator' && !commonDeclarations.has(node)) bindingNames(node.id, shadowed);
    // A declaration we recognize may bind a different name too (including require).
    // Count those as ordinary bindings, and never assume an assignment leaves require unchanged.
    if (commonDeclarations.has(node)) {
      const names = new Set();
      bindingNames(node.id, names);
      for (const name of names) if (!commonBindings.has(name) || name === 'require') shadowed.add(name);
    }
    if (node.type === 'AssignmentExpression') {
      bindingNames(node.left, shadowed);
      mutatedNamespace(node.left);
    }
    if (node.type === 'UpdateExpression') {
      bindingNames(node.argument, shadowed);
      mutatedNamespace(node.argument);
    }
    if (node.type === 'UnaryExpression' && node.operator === 'delete') mutatedNamespace(node.argument);
    if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      bindingNames(node.left, shadowed);
      mutatedNamespace(node.left);
    }
    if (node.type === 'CatchClause') bindingNames(node.param, shadowed);
    if (/Function|Method/.test(node.type)) {
      bindingNames(node.id, shadowed);
      for (const param of node.params ?? []) bindingNames(param, shadowed);
    }
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') bindingNames(node.id, shadowed);
  });
  if (!shadowed.has('require')) for (const [binding, api] of commonBindings) imports.set(binding, api);
  const found = [];
  walkNodes(program, (node, conditional) => {
    if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
    const callee = node.callee;
    let api, binding;
    if (callee?.type === 'Identifier' && imports.has(callee.name)) {
      binding = callee.name; api = imports.get(binding);
    } else if ((callee?.type === 'MemberExpression' || callee?.type === 'OptionalMemberExpression') &&
      callee.object?.type === 'Identifier' && namespaces.has(callee.object.name)) {
      binding = callee.object.name;
      api = callee.computed ? literalText(callee.property) : callee.property?.name;
    }
    else if ((callee?.type === 'MemberExpression' || callee?.type === 'OptionalMemberExpression') &&
      !shadowed.has('require') && requireCall(callee.object)) {
      binding = 'require';
      api = callee.computed ? literalText(callee.property) : callee.property?.name;
    }
    if (!CHILD_APIS.has(api)) return;
    const argument = node.arguments[0];
    const name = literalText(argument);
    const options = node.arguments.slice(1).filter(arg => arg.type === 'ObjectExpression');
    const shell = options.some(option => option.properties.some(prop =>
      prop.type === 'SpreadElement' || prop.computed ||
      ((prop.key?.name ?? prop.key?.value) === 'shell' && !(prop.value?.type === 'BooleanLiteral' && prop.value.value === false))));
    // For non-array option expressions the source cannot prove that a shell is not selected.
    const ambiguousOptions = node.arguments.slice(1).some(arg =>
      !['ArrayExpression', 'ObjectExpression', 'FunctionExpression', 'ArrowFunctionExpression', 'NullLiteral'].includes(arg.type));
    const reason = shadowed.has(binding) ? 'shadowed-binding'
      : api === 'exec' || api === 'execSync' || shell || ambiguousOptions ? 'shell-or-options'
      : typeof name !== 'string' || !name ? 'computed-executable' : null;
    const deferred = reason ?? (conditional || node.type === 'OptionalCallExpression' ? 'conditional-executable' : null);
    found.push({ name: reason ? null : name, how: api, start: node.start, end: node.end, deferred });
  });
  return found.sort((a, b) => a.start - b.start);
}
