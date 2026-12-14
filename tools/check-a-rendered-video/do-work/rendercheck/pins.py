"""Per-check pins: the identity of what one check is made of, so a change to one check voids only that check's recorded answers.
A check's pin is the BLAKE3 of the code it runs and the limits sections that code reads, both found from the code itself, never listed by hand:
  - code: the check's module and ctx.py (the context every check is handed), and every file they import or run, transitively: relative imports
    inside rendercheck, plain imports of a module beside the importing file or in do-work (drawn_spec.py) or in the hearing road's folder ctx.py
    imports from (tool_python.py), a program a module runs, named by a string constant like 'vision_landmarks.py' or 'wordtime.py', and a
    file of another Workshop tool named by a string constant from the tools folder, like 'track-and-compare-movement/do-work/swing_contact.py'
    (a .py file is read for what it imports and runs in turn; any other file, like a .mjs program, is pinned as its bytes);
  - sections: every limits section any of that code reads, written `<x>.cfg['section']` or `<x>.cfg.get('section')`. Reading the whole limits any
    other way (`c = ctx.cfg`, `f(ctx.cfg)`) is refused, so a section read cannot hide from the pin.
A person who records verdicts on a check's findings keeps the pin beside them and knows from it when that check changed.
Why (Dec 9 2026): the hand-kept list missed imports (dwell's drawn_spec.py, exits' and cutout-bottom's checks/in_frame.py) and a section a
helper reads (sfx.py's sound_mix), so those pins stayed the same while the code under them changed."""
import ast
import json
import os
import re

from . import config, ctx

HERE = os.path.dirname(os.path.abspath(__file__))
DO_WORK = os.path.dirname(HERE)
TOOLS = os.path.dirname(os.path.dirname(DO_WORK))      # pins name each file from here: <tool>/do-work/..., the same on every computer
IMPORT_ROOTS = (DO_WORK, str(ctx.AUDIO_TRANSCRIPTION))      # where a plain import resolves beside the importing file's own folder
PROGRAM = re.compile(r'[\w-]+\.py')
TOOL_FILE = re.compile(r'[\w-]+/do-work/[\w./-]+\.(py|mjs)')
# check name (as the command line and the report name it): its module in rendercheck/checks. The order is the report's order.
CHECK_MODULES = {
    'in-frame': 'in_frame',
    'joins': 'joins',
    'cut-placement': 'cut_placement',
    'word-clip': 'word_clip',
    'final-words-match-the-outline': 'final_words',
    'jitter': 'jitter',
    'text': 'text',
    'face': 'face',
    'exits': 'exits',
    'dwell': 'dwell',
    'caption-tail': 'caption_tail',
    'type-sync': 'type_sync',
    'cutout-bottom': 'cutout_bottom',
    'backing': 'backing',
    'movement': 'movement',
    'comparison-sync': 'comparison_sync',
    'serves-about': 'serves_about',
    'bridge': 'bridge',
    'variety': 'variety',
    'sound-harsh': 'sound_harsh',
    'sound-balance': 'sound_balance',
    'settle': 'settle',
    'internal-text': 'internal_text',
    'text-size': 'text_size',
    'tempo': 'tempo',
    'zoom': 'zoom',
    'devices': 'devices',
    'placement': 'placement',
    'info-added': 'info_added',
    'motion-blur': 'motion_blur',
    'sound-sync': 'sound_sync',
    'camera': 'camera',
    'reused-footage': 'reused_footage',
    'label-time': 'label_time',
    'math-shown': 'math_shown',
    'cue': 'cue',
    'broll': 'broll',
    'filler-words-cut': 'filler_words',
    'sound-loops': 'sound_loops',
    'mix-repeats': 'mix_repeats',
    'held-face': 'held_face',
    'safe-zone': 'safe_zone',
    'caption-centering': 'caption_centering',
    'caption-in-bars': 'caption_in_bars',
    'caption-size': 'caption_size',
}
# sections a check reads when the person's limits hold them, and does without otherwise (placement's side balance reads the variety ledger and names the
# source files from the reused_footage cut project): in the check's pin like every section it reads, never required for it to run
OPTIONAL_SECTIONS = {'placement': ('variety', 'reused_footage'), 'held-face': ('variety', 'reused_footage')}


class UnpinnableRead(ValueError):
    """Code that reads the limits in a way the pin cannot see, named with its file and line."""


def _read(path):
    with open(path, 'rb') as f:
        return f.read().decode('utf-8')


def _module_file(base, parts):
    """The file of module `parts` under folder `base` (a .py file or a package's __init__.py), or None."""
    path = os.path.join(base, *parts)
    for cand in (path + '.py', os.path.join(path, '__init__.py')):
        if parts and os.path.isfile(cand):
            return os.path.normpath(cand)
    return None


def _imported(path, tree):
    """The files inside this tool or the hearing road that the module at `path` imports or runs."""
    here = os.path.dirname(path)
    roots = (here,) + IMPORT_ROOTS
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            parts = (node.module or '').split('.') if node.module else []
            bases = [os.path.normpath(os.path.join(here, *(['..'] * (node.level - 1))))] if node.level else list(roots)
            for base in bases:
                hits = [_module_file(base, parts)] + [_module_file(base, parts + [a.name]) for a in node.names]
                if any(hits):
                    found += [h for h in hits if h]
                    break
        elif isinstance(node, ast.Import):
            for a in node.names:
                found += [h for h in (_module_file(base, a.name.split('.')) for base in roots) if h][:1]
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and TOOL_FILE.fullmatch(node.value) and '..' not in node.value.split('/'):
            if os.path.isfile(os.path.join(TOOLS, node.value)):
                found.append(os.path.normpath(os.path.join(TOOLS, node.value)))
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and PROGRAM.fullmatch(node.value):
            for base in (here, os.path.dirname(here)) + IMPORT_ROOTS:      # a program run beside the module, in the package above it, or in a root
                if os.path.isfile(os.path.join(base, node.value)):
                    found.append(os.path.normpath(os.path.join(base, node.value)))
                    break
    return found


def _cfg_attr(node):
    return isinstance(node, ast.Attribute) and node.attr == 'cfg'


def _sections(path, tree):
    """Every limits section the module reads; UnpinnableRead when it reads the whole limits in a way that hides which sections."""
    seen = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Subscript) and _cfg_attr(node.value) and isinstance(node.slice, ast.Constant):
            seen.add(id(node.value))
            yield node.slice.value
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == 'get' and _cfg_attr(node.func.value)
              and node.args and isinstance(node.args[0], ast.Constant)):
            seen.add(id(node.func.value))
            yield node.args[0].value
    for node in ast.walk(tree):
        if _cfg_attr(node) and isinstance(node.ctx, ast.Load) and id(node) not in seen:
            raise UnpinnableRead(f'{os.path.relpath(path, TOOLS)}:{node.lineno} reads the limits as a whole (not cfg[\'section\'] or cfg.get(\'section\')), '
                                 'so the pin cannot know which sections it reads')


def scope(name, _parsed=None):
    """{'files': [file paths from tools/, sorted], 'sections': [limits sections, sorted]} that check `name` runs on: its module, ctx.py and
    everything they import or run, and every section that code reads (with the check's optional sections)."""
    parsed = {} if _parsed is None else _parsed
    todo = [os.path.join(HERE, 'checks', CHECK_MODULES[name] + '.py'), os.path.join(HERE, 'ctx.py')]
    files, sections = set(), set(OPTIONAL_SECTIONS.get(name, ()))
    while todo:
        path = os.path.normpath(todo.pop())
        if path in files:
            continue
        files.add(path)
        if path not in parsed and not path.endswith('.py'):
            parsed[path] = ([], set())
        if path not in parsed:
            tree = ast.parse(_read(path), path)
            parsed[path] = (_imported(path, tree), set(_sections(path, tree)))
        imports, read = parsed[path]
        todo += imports
        sections |= read
    return {'files': sorted(os.path.relpath(f, TOOLS) for f in files), 'sections': sorted(sections)}


def required_sections(name):
    """The limits sections check `name` cannot run without: every section its code reads but its optional ones."""
    return sorted(set(scope(name)['sections']) - set(OPTIONAL_SECTIONS.get(name, ())))


def check_pins(cfg):
    """{check name: BLAKE3 hex} for every check, from the given (already merged) config and the code on disk."""
    parsed, out = {}, {}
    for name in CHECK_MODULES:
        s = scope(name, parsed)
        body = {'sections': {k: cfg.get(k) for k in s['sections']}, 'code': {f: _read(os.path.join(TOOLS, f)) for f in s['files']}}
        out[name] = config.blake3_hex(json.dumps(body, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode())
    return out
