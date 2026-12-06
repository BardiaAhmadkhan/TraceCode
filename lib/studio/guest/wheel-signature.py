"""Check a bounded static Python call contract without importing either distribution."""
import ast
import inspect
import json
import sys
import zipfile
from pathlib import PurePosixPath


def source(archive, module):
    name = module.replace(".", "/")
    for path in (name + ".py", name + "/__init__.py"):
        try:
            member = archive.getinfo(path)
        except KeyError:
            continue
        if member.file_size > 262144:
            return None
        with archive.open(member) as data:
            return ast.parse(data.read(262145))
    return None


def signature(archive, module, name, namespace, seen):
    if (module, name) in seen or len(seen) >= 6 or not module.startswith(namespace + "."):
        return None
    seen.add((module, name))
    tree = source(archive, module)
    if tree is None:
        return None
    definitions = []
    for n in tree.body:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            if n.decorator_list:
                return None
            definitions.append(n.args)
        elif isinstance(n, ast.ImportFrom):
            if any(a.name == "*" for a in n.names):
                return None
            for a in n.names:
                if (a.asname or a.name) == name:
                    if n.level or not n.module:
                        return None
                    definitions.append((n.module, a.name))
        elif isinstance(n, ast.ClassDef) and n.name == name:
            return None
        elif not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if any(isinstance(x, ast.alias) and (x.asname or x.name.split('.')[0]) in (name, "*") for x in ast.walk(n)):
                return None
            if any(isinstance(x, ast.Name) and x.id == name and isinstance(x.ctx, (ast.Store,ast.Del)) for x in ast.walk(n)):
                return None
    if len(definitions) != 1:
        return None
    args = definitions[0]
    if isinstance(args, tuple):
        return signature(archive, *args, namespace, seen)
    P = inspect.Parameter
    pos = args.posonlyargs + args.args
    parameters = [
        P(a.arg, P.POSITIONAL_ONLY if i < len(args.posonlyargs) else P.POSITIONAL_OR_KEYWORD,
          default=None if i >= len(pos)-len(args.defaults) else P.empty)
        for i, a in enumerate(pos)
    ]
    if args.vararg:
        parameters.append(P(args.vararg.arg, P.VAR_POSITIONAL))
    parameters.extend(P(a.arg, P.KEYWORD_ONLY, default=None if default is not None else P.empty)
                      for a, default in zip(args.kwonlyargs, args.kw_defaults))
    if args.kwarg:
        parameters.append(P(args.kwarg.arg, P.VAR_KEYWORD))
    return inspect.Signature(parameters)


def disposition(consumer, provider, module, owner, method, namespace, submodule, function):
    tree = source(consumer, module)
    if tree is None:
        return "unknown"
    imports = [a.asname or a.name for n in tree.body if isinstance(n,ast.ImportFrom)
               and n.level == 0 and n.module == namespace for a in n.names if a.name == submodule]
    if len(imports) != 1:
        return "unknown"
    alias = imports[0]
    if sum(isinstance(n, ast.alias) and (n.asname or n.name.split('.')[0]) == alias for n in ast.walk(tree)) != 1:
        return "unknown"
    if any((isinstance(n, ast.arg) and n.arg == alias) or
           (isinstance(n, (ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)) and n.name == alias) or
           (isinstance(n, ast.Name) and n.id == alias and isinstance(n.ctx,(ast.Store,ast.Del)))
           for n in ast.walk(tree)):
        return "unknown"
    classes = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == owner]
    if len(classes) != 1:
        return "unknown"
    methods = [n for n in classes[0].body if isinstance(n, (ast.FunctionDef,ast.AsyncFunctionDef)) and n.name == method]
    if len(methods) != 1:
        return "unknown"
    calls = [n for n in ast.walk(methods[0]) if isinstance(n, ast.Call)
             and isinstance(n.func, ast.Attribute) and n.func.attr == function
             and isinstance(n.func.value, ast.Name) and n.func.value.id == alias]
    if not calls:
        return "unknown"
    form = signature(provider, namespace + "." + submodule, function, namespace, set())
    if form is None:
        return "unknown"
    for c in calls:
        if any(isinstance(a, ast.Starred) for a in c.args) or any(k.arg is None for k in c.keywords):
            return "unknown"
        try:
            form.bind(*([None]*len(c.args)), **{k.arg:None for k in c.keywords})
        except TypeError:
            return "incompatible"
    return "compatible"


if __name__ == "__main__":
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_AS,(192 << 20,192 << 20))
        resource.setrlimit(resource.RLIMIT_CPU,(4,5))
        first, second = sys.argv[1:3]
        if not all(PurePosixPath(p).parent in (PurePosixPath("/tmp/tc-wheels"),PurePosixPath("/tmp/tc-wheels-compatible"))
                   and p.endswith(".whl") for p in (first,second)):
            raise ValueError("Unexpected wheel path")
        with zipfile.ZipFile(first) as c, zipfile.ZipFile(second) as p:
            result = disposition(c,p,*sys.argv[3:])
    except (ValueError, OSError, SyntaxError, KeyError, MemoryError, RecursionError, RuntimeError, zipfile.BadZipFile):
        result = "unknown"
    print(json.dumps(result))
