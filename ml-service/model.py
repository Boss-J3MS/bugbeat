# ═══════════════════════════════════════════════
#  BUGBEAT — model.py
#  Random Forest + Neural Network ensemble.
#  Both read the extracted code features and output
#  the probability that the code has an error.
#
#  Model v2 (models/features.json version 2) reads 27
#  features: the 25 code metrics + the 2 parse features
#  from parse_features.py. The RF/NN weights come from
#  models/fusion.json. Older models (no features.json)
#  still load with the 25 metrics and the 40/60 split.
# ═══════════════════════════════════════════════

import json
import os
import numpy as np
import joblib
import torch
import torch.nn as nn

MODEL_DIR     = os.path.join(os.path.dirname(__file__), 'models')
RF_PATH       = os.path.join(MODEL_DIR, 'random_forest.pkl')
NN_PATH       = os.path.join(MODEL_DIR, 'neural_net.pth')
SCALER_PATH   = os.path.join(MODEL_DIR, 'scaler.pkl')
FEATURES_PATH = os.path.join(MODEL_DIR, 'features.json')
FUSION_PATH   = os.path.join(MODEL_DIR, 'fusion.json')

# The 25 code metrics, in training order
FEATURE_KEYS = [
    'loc', 'lloc', 'sloc', 'comments', 'comment_ratio',
    'num_functions', 'cc_total', 'cc_max', 'cc_avg', 'cc_high_count',
    'h_volume', 'h_difficulty', 'h_effort', 'h_bugs',
    'maintainability', 'max_indent_depth', 'nested_blocks',
    'num_loops', 'num_conditions', 'num_try_catch',
    'num_returns', 'num_classes', 'num_imports',
    'max_line_length', 'avg_line_length'
]

INPUT_DIM = len(FEATURE_KEYS)


def load_json(path):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None


def model_feature_keys():
    """The feature order the saved models were trained with."""
    info = load_json(FEATURES_PATH)
    if info and info.get('feature_keys'):
        return list(info['feature_keys'])
    return list(FEATURE_KEYS)


# ── Neural Network definition ──────────────────
class CodeComplexityNet(nn.Module):
    def __init__(self, input_dim: int):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(input_dim, 128),
            nn.BatchNorm1d(128),
            nn.ReLU(),
            nn.Dropout(0.3),

            nn.Linear(128, 64),
            nn.BatchNorm1d(64),
            nn.ReLU(),
            nn.Dropout(0.2),

            nn.Linear(64, 32),
            nn.ReLU(),

            nn.Linear(32, 1),
            nn.Sigmoid()
        )

    def forward(self, x):
        return self.net(x)


class EnsembleModel:
    """
    Loads the RF + NN models and combines their predictions.
    Falls back to heuristic scoring if the models are not there.
    """

    def __init__(self):
        self.rf = None
        self.nn = None
        self.scaler = None
        self.trained = False
        self.keys = model_feature_keys()
        self.version = 1
        self.w_rf, self.w_nn = 0.4, 0.6
        self._load()

    def _load(self):
        try:
            fusion = load_json(FUSION_PATH)
            if fusion:
                self.version = int(fusion.get('version', 1))
                ens = fusion.get('ensemble') or {}
                if 'rf' in ens and 'nn' in ens:
                    self.w_rf, self.w_nn = float(ens['rf']), float(ens['nn'])
            if os.path.exists(RF_PATH):
                self.rf = joblib.load(RF_PATH)
            if os.path.exists(SCALER_PATH):
                self.scaler = joblib.load(SCALER_PATH)
            if os.path.exists(NN_PATH):
                self.nn = CodeComplexityNet(len(self.keys))
                self.nn.load_state_dict(torch.load(NN_PATH, map_location='cpu'))
                self.nn.eval()
            self.trained = self.rf is not None and self.nn is not None
            if self.trained:
                print(f'[Model] Loaded RF + NN (v{self.version}, {len(self.keys)} features, '
                      f'RF {self.w_rf:.0%} / NN {self.w_nn:.0%}).')
        except Exception as e:
            print(f'[Model] Could not load saved models: {e}')
            self.trained = False

    def features_to_vector(self, features: dict) -> np.ndarray:
        return np.array([float(features.get(k, 0.0) or 0.0) for k in self.keys], dtype=np.float32)

    def predict(self, features: dict) -> dict:
        if self.trained:
            return self._ensemble_predict(self.features_to_vector(features))
        return self._heuristic_predict(features)

    def _ensemble_predict(self, vec: np.ndarray) -> dict:
        vec = np.nan_to_num(vec, nan=0.0, posinf=1e6, neginf=0.0)
        if self.scaler:
            vec_scaled = self.scaler.transform(vec.reshape(1, -1))[0].astype(np.float32)
        else:
            vec_scaled = vec

        rf_prob = float(self.rf.predict_proba(vec_scaled.reshape(1, -1))[0][1])
        with torch.no_grad():
            nn_prob = float(self.nn(torch.from_numpy(vec_scaled).unsqueeze(0)).squeeze())

        ensemble_score = self.w_rf * rf_prob + self.w_nn * nn_prob

        return {
            'rf_score':       round(rf_prob, 4),
            'nn_score':       round(nn_prob, 4),
            'ensemble_score': round(ensemble_score, 4),
            'source':         'trained_model',
            'version':        self.version,
        }

    def _heuristic_predict(self, features: dict) -> dict:
        """
        Rule-based scoring used when no trained models are found.
        Based on well-known complexity thresholds.
        """
        score = 0.0
        weight_total = 0.0

        def add(value, threshold, max_score, weight):
            nonlocal score, weight_total
            ratio = min(value / max(threshold, 1), 2.0)
            score += min(ratio, 1.0) * max_score * weight
            weight_total += weight

        add(features.get('cc_max', 0), 10, 1.0, 0.30)
        add(features.get('cc_avg', 0), 5, 1.0, 0.20)
        add(features.get('nested_blocks', 0), 4, 1.0, 0.15)
        add(features.get('max_indent_depth', 0), 6, 1.0, 0.10)
        add(features.get('h_difficulty', 0), 30, 1.0, 0.10)
        add(features.get('h_bugs', 0), 1, 1.0, 0.10)
        add(100 - features.get('maintainability', 100), 40, 1.0, 0.05)

        final = score / max(weight_total, 1.0)
        final = max(0.0, min(1.0, final))

        return {
            'rf_score':       round(final, 4),
            'nn_score':       round(final, 4),
            'ensemble_score': round(final, 4),
            'source':         'heuristic',
            'version':        0,
        }


# Singleton instance
_model = None


def get_model() -> EnsembleModel:
    """Returns the Random Forest + Neural Network ensemble, loading it only once."""
    global _model
    if _model is None:
        _model = EnsembleModel()
    return _model


def score_to_risk(score: float) -> str:
    if score < 0.25: return 'low'
    if score < 0.50: return 'medium'
    if score < 0.75: return 'high'
    return 'very_high'


def risk_to_beat_intensity(risk: str) -> str:
    """Maps risk level to beat intensity for the BugBeat music engine."""
    return {
        'low':       'clean',
        'medium':    'warning',
        'high':      'error',
        'very_high': 'critical'
    }.get(risk, 'clean')
