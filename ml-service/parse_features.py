# ═══════════════════════════════════════════════
#  BUGBEAT — parse_features.py
#  "Does the code parse?" features for the Random Forest and the Neural
#  Network (model v2). tree-sitter reads all 8 languages, so no compilers
#  are needed on the machine that runs the ML service.
#
#    parse_features(code, lang) -> {'parse_ok': 0/1, 'parse_errors': n}
#
#  parse_errors counts the syntax error spots tree-sitter finds (ERROR and
#  MISSING nodes), capped at 50. Without tree-sitter installed, every
#  program counts as parsing fine (parse_ok 1), so the service still runs,
#  only without this signal: install it with
#  pip install tree-sitter-language-pack
# ═══════════════════════════════════════════════

PARSE_KEYS = ['parse_ok', 'parse_errors']

# BugBeat language value -> tree-sitter grammar name
GRAMMAR = {'python': 'python', 'javascript': 'javascript', 'typescript': 'typescript',
           'java': 'java', 'c': 'c', 'cpp': 'cpp', 'kotlin': 'kotlin', 'php': 'php'}

_parsers = {}


def _parser(lang):
    name = GRAMMAR.get((lang or '').lower())
    if not name:
        return None
    if name not in _parsers:
        try:
            from tree_sitter_language_pack import get_parser
            _parsers[name] = get_parser(name)
        except Exception as e:
            print(f'[parse_features] tree-sitter unavailable for {name}: {e}')
            _parsers[name] = None
    return _parsers[name]


def _count_errors(node, cap=50):
    count, stack = 0, [node]
    while stack and count < cap:
        n = stack.pop()
        if n.type == 'ERROR' or n.is_missing:
            count += 1
            continue
        if n.has_error:
            stack.extend(n.children)
    return count


def parse_features(code: str, lang: str) -> dict:
    p = _parser(lang)
    if p is None:
        return {'parse_ok': 1, 'parse_errors': 0}
    try:
        root = p.parse(code.encode('utf-8', 'replace')).root_node
    except Exception:
        return {'parse_ok': 0, 'parse_errors': 1}
    if not root.has_error:
        return {'parse_ok': 1, 'parse_errors': 0}
    return {'parse_ok': 0, 'parse_errors': max(1, _count_errors(root))}
