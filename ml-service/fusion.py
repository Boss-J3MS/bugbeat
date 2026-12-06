# ═══════════════════════════════════════════════
#  BUGBEAT — fusion.py
#  Combines the Random Forest, Neural Network and
#  CodeBERT scores into the final defect-risk score.
#  Also maps per-line risk for the beat grid.
#
#  Model v2: the fusion is a logistic regression learned
#  on the validation set (models/fusion.json):
#    fusion = sigmoid(intercept + w_rf * logit(RF)
#                     + w_nn * logit(NN) + w_cb * logit(CodeBERT))
#
#  Model v2.2 (fusion_v2_2.json, used when present): a
#  standardized logistic regression on 17 inputs — the RF
#  and NN scores, CodeBERT on the first 512 tokens and on
#  overlapping windows (max and mean), whether the code
#  parses, its length and its language. Fitted on the
#  validation set; 88.41% on the fresh test set.
#
#  When CodeBERT is not loaded, the RF/NN ensemble score
#  is used on its own. Older models without a combiner
#  keep the 50/50 ensemble/CodeBERT average.
# ═══════════════════════════════════════════════

import math
import os

from model import score_to_risk, risk_to_beat_intensity, load_json, FUSION_PATH, MODEL_DIR

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC_PATHS = [os.path.join(MODEL_DIR, 'fusion_v2_2.json'), os.path.join(HERE, 'fusion_v2_2.json')]

# BugBeat language value -> the language name the v2.2 fusion was trained with
LANG_NAME = {'javascript': 'JavaScript', 'python': 'Python', 'typescript': 'TypeScript', 'java': 'Java',
             'c': 'C', 'cpp': 'C++', 'kotlin': 'Kotlin', 'php': 'PHP'}

W_ENSEMBLE, W_CODEBERT = 0.5, 0.5   # only for models without a learned combiner

_combiner = None
_combiner_loaded = False
_spec = None
_spec_loaded = False


def get_spec():
    """The v2.2 fusion (fusion_v2_2.json), or None."""
    global _spec, _spec_loaded
    if not _spec_loaded:
        _spec_loaded = True
        for path in SPEC_PATHS:
            info = load_json(path)
            if info and info.get('version') == 3 and len(info.get('coef', [])) == len(info.get('inputs', [])):
                _spec = info
                print(f'[Fusion] v2.2 fusion loaded from {path} ({len(info["inputs"])} inputs).')
                break
    return _spec


def get_combiner():
    """The learned combiner weights from models/fusion.json, or None."""
    global _combiner, _combiner_loaded
    if not _combiner_loaded:
        _combiner_loaded = True
        info = load_json(FUSION_PATH) or {}
        c = info.get('combiner')
        if c and all(k in c for k in ('rf', 'nn', 'codebert', 'intercept')):
            _combiner = {k: float(c[k]) for k in ('rf', 'nn', 'codebert', 'intercept')}
            print(f'[Fusion] Learned combiner loaded: {_combiner}')
    return _combiner


def _logit(p: float) -> float:
    p = min(max(p, 1e-4), 1 - 1e-4)   # the same clipping as in training
    return math.log(p / (1 - p))


def _v22_inputs(spec, model_result, cb, features, lang):
    name = LANG_NAME.get((lang or '').lower(), '')
    n_tok = max(int(cb.get('n_tokens') or 2), 2)
    values = {
        'logit_rf':                   _logit(model_result['rf_score']),
        'logit_nn':                   _logit(model_result['nn_score']),
        'logit_codebert_first':       _logit(cb['first']),
        'logit_codebert_window_max':  _logit(cb['window_max']),
        'logit_codebert_window_mean': _logit(cb['window_mean']),
        'parse_ok':                   float(features.get('parse_ok', 1)),
        'log1p_parse_errors':         math.log1p(float(features.get('parse_errors', 0) or 0)),
        'log_tokens':                 math.log(n_tok),
        'over_512_tokens':            1.0 if n_tok > 512 else 0.0,
    }
    for l in spec['languages']:
        values[f'lang_{l}'] = 1.0 if l == name else 0.0
    return [values[k] for k in spec['inputs']]


def combine(model_result: dict, cb, features: dict = None, lang: str = None):
    """Returns (fusion_score, method). cb = the CodeBERT window scores, or None."""
    ensemble = model_result['ensemble_score']
    trained = model_result.get('source') == 'trained_model'

    if cb is None:
        return ensemble, 'ensemble_only'

    spec = get_spec()
    if spec and trained:
        x = _v22_inputs(spec, model_result, cb, features or {}, lang)
        z = spec['intercept'] + sum(w * (v - m) / s for w, v, m, s in
                                    zip(spec['coef'], x, spec['mean'], spec['scale']))
        return 1 / (1 + math.exp(-z)), 'v2.2_fusion'

    combiner = get_combiner()
    if combiner and trained:
        z = (combiner['intercept']
             + combiner['rf'] * _logit(model_result['rf_score'])
             + combiner['nn'] * _logit(model_result['nn_score'])
             + combiner['codebert'] * _logit(cb['first']))
        return 1 / (1 + math.exp(-z)), 'learned_combiner'

    return W_ENSEMBLE * ensemble + W_CODEBERT * cb['first'], 'weighted_average'


def fuse_scores(
    model_result: dict,
    codebert,
    features: dict,
    per_function: list,
    line_risk_map: dict,
    codebert_chunks: list,
    lang: str = None
) -> dict:
    """Combines all model outputs into the final result.
    codebert = the CodeBERT window scores (predict_windows), or None."""
    fusion_score, method = combine(model_result, codebert, features, lang)
    fusion_score = round(max(0.0, min(1.0, fusion_score)), 4)

    risk_level = score_to_risk(fusion_score)
    beat_hint  = risk_to_beat_intensity(risk_level)

    per_line = build_per_line(line_risk_map, codebert_chunks)

    return {
        'fusion_score':  fusion_score,
        'fusion_method': method,
        'risk_level':    risk_level,
        'beat_hint':     beat_hint,
        'scores': {
            'random_forest':  model_result.get('rf_score'),
            'neural_network': model_result.get('nn_score'),
            'ensemble':       round(model_result['ensemble_score'], 4),
            'codebert':       None if codebert is None else codebert['first'],
            'codebert_window_max':  None if codebert is None else codebert['window_max'],
            'codebert_window_mean': None if codebert is None else codebert['window_mean'],
        },
        'per_function':  per_function,
        'per_line':      per_line,
        'summary':       build_summary(fusion_score, risk_level, features)
    }


def build_per_line(line_risk_map: dict, codebert_chunks: list) -> list:
    """
    Merges the static line risk map with the CodeBERT chunk scores.
    Returns a list sorted by line number.
    """
    cb_map = {}
    for chunk in codebert_chunks:
        score = chunk['codebert_score']
        for line in range(chunk['start_line'], chunk['end_line'] + 1):
            cb_map[line] = score

    per_line = []
    for line_num, static_risk in sorted(line_risk_map.items()):
        cb_score = cb_map.get(line_num, 0.0)

        static_score = {'low': 0.1, 'medium': 0.4, 'high': 0.7, 'very_high': 1.0}[static_risk]

        # Blend: 60% static, 40% CodeBERT
        blended = 0.6 * static_score + 0.4 * cb_score
        risk    = score_to_risk(blended)
        beat    = risk_to_beat_intensity(risk)

        per_line.append({
            'line':        line_num,
            'risk':        risk,
            'beat':        beat,
            'score':       round(blended, 4),
            'cb_score':    round(cb_score, 4),
            'static_risk': static_risk
        })

    return per_line


def build_summary(score: float, risk: str, features: dict) -> str:
    cc_max  = features.get('cc_max', 0)
    loc     = features.get('loc', 0)
    nesting = features.get('nested_blocks', 0)

    msgs = []
    if features.get('parse_ok', 1) == 0:
        n = int(features.get('parse_errors', 1) or 1)
        msgs.append(f'{n} syntax error location{"s" if n != 1 else ""} found by the parser')

    if cc_max > 10:
        msgs.append(f'very high cyclomatic complexity ({cc_max})')
    elif cc_max > 5:
        msgs.append(f'moderate cyclomatic complexity ({cc_max})')

    if nesting > 5:
        msgs.append(f'deeply nested code ({nesting} levels)')

    if loc > 200:
        msgs.append(f'large file ({loc} lines)')

    base = {
        'low':       'Code looks well-structured.',
        'medium':    'Some complexity detected.',
        'high':      'High complexity — consider refactoring.',
        'very_high': 'Very high complexity — significant refactoring recommended.'
    }[risk]

    if msgs:
        return f"{base} Issues: {', '.join(msgs)}."
    return base
