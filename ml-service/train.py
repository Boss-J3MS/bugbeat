"""
BugBeat ML training and evaluation on the Project CodeNet sample.

Trains the Random Forest, the Neural Network and the CodeBERT
classification head on the same features and code the live system uses,
then evaluates every model on held-out test problems and searches the
fusion weights on the validation problems.

Usage (from the BugBeat folder, after ml-data/codenet_sample.py):
    python ml-service\\train.py

The slow part is reading every sample with CodeBERT. Its results are
saved as it goes, so if the run is stopped, running the same command
again continues where it left off.

Output:
    ml-data/models_codenet/   random_forest.pkl, neural_net.pth, scaler.pkl, codebert_head.pt
    ml-data/results/          metrics, confusion matrices, weight search and per-language results
"""
import csv
import itertools
import json
import os
import random
import sys
import time
import warnings

import numpy as np
import joblib
import torch
import torch.nn as nn
from sklearn.ensemble import RandomForestClassifier
from sklearn.preprocessing import StandardScaler
from sklearn.metrics import (accuracy_score, precision_score, recall_score,
                             f1_score, roc_auc_score, confusion_matrix)

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from model import CodeComplexityNet, FEATURE_KEYS, INPUT_DIM            # noqa: E402
from codebert import CodeBERTClassifier, MODEL_NAME, HIDDEN_DIM, MAX_TOKENS  # noqa: E402
from extractor import extract_features                                  # noqa: E402
from generic_extractor import extract_features_generic                  # noqa: E402

warnings.filterwarnings('ignore')
DATA_DIR = os.path.join(os.path.dirname(HERE), 'ml-data')
SAMPLE = os.path.join(DATA_DIR, 'codenet_sample.jsonl')
CACHE = os.path.join(DATA_DIR, 'cache')
MODELS_OUT = os.path.join(DATA_DIR, 'models_codenet')
RESULTS = os.path.join(DATA_DIR, 'results')
SEED = 42

# CodeNet language name -> the value BugBeat's ML service receives
LANG_KEY = {'JavaScript': 'javascript', 'Python': 'python', 'TypeScript': 'typescript',
            'Java': 'java', 'C': 'c', 'C++': 'cpp', 'Kotlin': 'kotlin', 'PHP': 'php'}

# Weights the live system uses now
LIVE_ENSEMBLE = (0.4, 0.6)          # RF, NN
LIVE_FUSION = (0.5, 0.5, 0.0)       # ensemble, CodeBERT, heuristic (fusion.py)


def set_seed():
    random.seed(SEED)
    np.random.seed(SEED)
    torch.manual_seed(SEED)


def scored(code):
    """Blank lines are left out, the same as the live /complexity endpoint."""
    return '\n'.join(line for line in code.split('\n') if line.strip())


def log(msg):
    print(time.strftime('%H:%M:%S'), msg, flush=True)


# ── 1. Load the sample ─────────────────────────
def load_sample():
    rows = []
    with open(SAMPLE, encoding='utf-8') as f:
        for line in f:
            r = json.loads(line)
            r['code'] = scored(r['code'])
            if r['code'].strip():
                rows.append(r)
    return rows


# ── 2. Code metrics (same extractors as the live system) ──
def features_for(rows):
    path = os.path.join(CACHE, 'features.npy')
    if os.path.exists(path):
        X = np.load(path)
        if len(X) == len(rows):
            return X
    log(f'Extracting code metrics for {len(rows):,} samples...')
    X = np.zeros((len(rows), INPUT_DIM), dtype=np.float32)
    for i, r in enumerate(rows):
        lang = LANG_KEY[r['language']]
        try:
            f = extract_features(r['code']) if lang == 'python' else extract_features_generic(r['code'], lang)
        except Exception:
            f = {}
        X[i] = [float(f.get(k, 0) or 0) for k in FEATURE_KEYS]
        if (i + 1) % 2000 == 0:
            log(f'  metrics {i + 1:,}/{len(rows):,}')
    X = np.nan_to_num(X, nan=0.0, posinf=1e6, neginf=0.0)
    np.save(path, X)
    return X


def heuristic(X):
    """The rule in fusion.py: highest complexity and nesting depth."""
    cc_max = X[:, FEATURE_KEYS.index('cc_max')]
    nesting = X[:, FEATURE_KEYS.index('nested_blocks')]
    return np.minimum((cc_max / 15.0) * 0.6 + (nesting / 8.0) * 0.4, 1.0)


# ── 3. CodeBERT embeddings (slow; saved as it goes) ──
def embeddings_for(rows):
    from transformers import AutoTokenizer, AutoModel
    path, done_path = os.path.join(CACHE, 'codebert_emb.npy'), os.path.join(CACHE, 'codebert_done.npy')
    n = len(rows)
    if os.path.exists(path) and os.path.exists(done_path):
        E, done = np.load(path), np.load(done_path)
        if len(E) != n:
            E, done = np.zeros((n, HIDDEN_DIM), dtype=np.float32), np.zeros(n, dtype=bool)
    else:
        E, done = np.zeros((n, HIDDEN_DIM), dtype=np.float32), np.zeros(n, dtype=bool)
    if done.all():
        return E

    torch.set_num_threads(max(1, os.cpu_count() or 1))
    log('Loading CodeBERT...')
    tok = AutoTokenizer.from_pretrained(MODEL_NAME)
    bert = AutoModel.from_pretrained(MODEL_NAME).eval()
    order = [i for i in sorted(range(n), key=lambda i: len(rows[i]['code'])) if not done[i]]
    batch, start, total = 16, time.time(), len(order)
    log(f'Reading {total:,} samples with CodeBERT (this is the slow part)...')
    for b in range(0, total, batch):
        idx = order[b:b + batch]
        enc = tok([rows[i]['code'] for i in idx], return_tensors='pt', max_length=MAX_TOKENS,
                  truncation=True, padding=True)
        with torch.no_grad():
            out = bert(**enc).last_hidden_state[:, 0, :].numpy()
        E[idx], done[idx] = out, True
        k = b + len(idx)
        if (b // batch) % 25 == 0 or k == total:
            np.save(path, E)
            np.save(done_path, done)
            rate = k / max(time.time() - start, 1)
            log(f'  CodeBERT {k:,}/{total:,}  (about {(total - k) / max(rate, 1e-6) / 60:.0f} min left)')
    np.save(path, E)
    np.save(done_path, done)
    return E


# ── 4. Training helpers ────────────────────────
def train_torch(net, Xtr, ytr, Xva, yva, epochs, lr=1e-3, batch=64, patience=8):
    """BCELoss on the sigmoid output, keeping the epoch with the best validation loss."""
    opt = torch.optim.Adam(net.parameters(), lr=lr, weight_decay=1e-4)
    loss_fn = nn.BCELoss()
    Xtr_t, ytr_t = torch.FloatTensor(Xtr), torch.FloatTensor(ytr).unsqueeze(1)
    Xva_t, yva_t = torch.FloatTensor(Xva), torch.FloatTensor(yva).unsqueeze(1)
    best, best_state, wait = float('inf'), None, 0
    for ep in range(epochs):
        net.train()
        perm = torch.randperm(len(Xtr_t))
        for s in range(0, len(perm), batch):
            j = perm[s:s + batch]
            if len(j) < 2:
                continue
            opt.zero_grad()
            loss = loss_fn(net(Xtr_t[j]), ytr_t[j])
            loss.backward()
            opt.step()
        net.eval()
        with torch.no_grad():
            vl = loss_fn(net(Xva_t), yva_t).item()
        if vl < best - 1e-4:
            best, best_state, wait = vl, {k: v.clone() for k, v in net.state_dict().items()}, 0
        else:
            wait += 1
            if wait >= patience:
                break
    net.load_state_dict(best_state)
    net.eval()
    return net


def predict_torch(net, X):
    with torch.no_grad():
        return net(torch.FloatTensor(X)).squeeze(1).numpy()


def metrics(y, p, threshold=0.5):
    pred = (p >= threshold).astype(int)
    tn, fp, fn, tp = confusion_matrix(y, pred, labels=[0, 1]).ravel()
    return {
        'accuracy': accuracy_score(y, pred), 'precision': precision_score(y, pred, zero_division=0),
        'recall': recall_score(y, pred, zero_division=0), 'f1': f1_score(y, pred, zero_division=0),
        'auc': roc_auc_score(y, p) if len(set(y)) > 1 else float('nan'),
        'tn': int(tn), 'fp': int(fp), 'fn': int(fn), 'tp': int(tp), 'n': int(len(y)),
    }


def main():
    set_seed()
    os.makedirs(CACHE, exist_ok=True)
    os.makedirs(MODELS_OUT, exist_ok=True)
    os.makedirs(RESULTS, exist_ok=True)

    rows = load_sample()
    y = np.array([r['label'] for r in rows], dtype=np.float32)
    split = np.array([r['split'] for r in rows])
    lang = np.array([r['language'] for r in rows])
    tr, va, te = split == 'train', split == 'validation', split == 'test'
    log(f'Samples: {len(rows):,}  (train {tr.sum():,}, validation {va.sum():,}, test {te.sum():,})')

    X = features_for(rows)
    E = embeddings_for(rows)
    H = heuristic(X)

    # Random Forest and Neural Network on the scaled code metrics
    scaler = StandardScaler().fit(X[tr])
    Xs = scaler.transform(X).astype(np.float32)
    log('Training Random Forest...')
    rf = RandomForestClassifier(n_estimators=200, max_depth=12, min_samples_split=5,
                                min_samples_leaf=2, class_weight='balanced',
                                random_state=SEED, n_jobs=-1).fit(Xs[tr], y[tr])
    p_rf = rf.predict_proba(Xs)[:, 1]
    log('Training Neural Network...')
    nn_model = train_torch(CodeComplexityNet(INPUT_DIM), Xs[tr], y[tr], Xs[va], y[va], epochs=80)
    p_nn = predict_torch(nn_model, Xs)
    log('Training CodeBERT classification head (CodeBERT itself stays frozen)...')
    head = train_torch(CodeBERTClassifier(), E[tr], y[tr], E[va], y[va], epochs=60, lr=5e-4)
    p_cb = predict_torch(head, E)

    # Weight search on the validation problems (F1 at threshold 0.5)
    log('Searching weights on the validation set...')
    ens_rows = []
    for a in np.round(np.arange(0, 1.01, 0.1), 1):
        pe = a * p_rf + (1 - a) * p_nn
        m = metrics(y[va], pe[va])
        ens_rows.append({'rf': float(a), 'nn': round(1 - float(a), 1), **m})
    ens_rows.sort(key=lambda r: (-r['f1'], -r['accuracy']))
    best_ens = (ens_rows[0]['rf'], ens_rows[0]['nn'])

    p_ens_live = LIVE_ENSEMBLE[0] * p_rf + LIVE_ENSEMBLE[1] * p_nn
    fus_rows = []
    steps = np.round(np.arange(0, 1.01, 0.1), 1)
    for a, b in itertools.product(steps, steps):
        a, b = float(a), float(b)
        c = round(1 - a - b, 1)
        if c < -1e-9:
            continue
        pf = a * p_ens_live + b * p_cb + c * H
        m = metrics(y[va], pf[va])
        fus_rows.append({'ensemble': a, 'codebert': b, 'heuristic': c, **m})
    fus_rows.sort(key=lambda r: (-r['f1'], -r['accuracy']))
    best_fus = (fus_rows[0]['ensemble'], fus_rows[0]['codebert'], fus_rows[0]['heuristic'])
    live_rank = next(i + 1 for i, r in enumerate(fus_rows)
                     if (r['ensemble'], r['codebert'], r['heuristic']) == LIVE_FUSION)

    # Test results (problems never seen in training or the weight search)
    scores = {
        'Random Forest': p_rf,
        'Neural Network': p_nn,
        'Ensemble (RF 40% + NN 60%)': p_ens_live,
        'CodeBERT': p_cb,
        'Complexity heuristic': H,
        f'Fusion {int(LIVE_FUSION[0]*100)}/{int(LIVE_FUSION[1]*100)}/{int(LIVE_FUSION[2]*100)} (live)':
            LIVE_FUSION[0] * p_ens_live + LIVE_FUSION[1] * p_cb + LIVE_FUSION[2] * H,
        f'Fusion {int(best_fus[0]*100)}/{int(best_fus[1]*100)}/{int(best_fus[2]*100)} (best on validation)':
            best_fus[0] * p_ens_live + best_fus[1] * p_cb + best_fus[2] * H,
    }
    overall = {name: metrics(y[te], p[te]) for name, p in scores.items()}
    per_lang = []
    for name, p in scores.items():
        for L in LANG_KEY:
            mask = te & (lang == L)
            if mask.sum():
                per_lang.append({'model': name, 'language': L, **metrics(y[mask], p[mask])})

    # Save results
    def write(name, rws):
        with open(os.path.join(RESULTS, name), 'w', newline='') as f:
            w = csv.DictWriter(f, fieldnames=list(rws[0].keys()))
            w.writeheader()
            w.writerows(rws)
    write('metrics_test_overall.csv', [{'model': k, **v} for k, v in overall.items()])
    write('metrics_test_per_language.csv', per_lang)
    write('weight_search_ensemble_validation.csv', ens_rows)
    write('weight_search_fusion_validation.csv', fus_rows)
    counts = []
    for L in LANG_KEY:
        for s in ['train', 'validation', 'test']:
            m = (lang == L) & (split == s)
            counts.append({'language': L, 'split': s, 'clean': int((y[m] == 0).sum()),
                           'with_errors': int((y[m] == 1).sum()), 'total': int(m.sum())})
    write('data_per_language.csv', counts)
    summary = {
        'samples': {'total': len(rows), 'train': int(tr.sum()), 'validation': int(va.sum()), 'test': int(te.sum())},
        'threshold': 0.5,
        'live_weights': {'ensemble': LIVE_ENSEMBLE, 'fusion': LIVE_FUSION},
        'best_validation_weights': {'ensemble': best_ens, 'fusion': best_fus},
        'live_fusion_rank_on_validation': live_rank, 'fusion_combinations_tested': len(fus_rows),
        'test_overall': overall,
    }
    with open(os.path.join(RESULTS, 'results.json'), 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    joblib.dump(scaler, os.path.join(MODELS_OUT, 'scaler.pkl'))
    joblib.dump(rf, os.path.join(MODELS_OUT, 'random_forest.pkl'))
    torch.save(nn_model.state_dict(), os.path.join(MODELS_OUT, 'neural_net.pth'))
    torch.save(head.state_dict(), os.path.join(MODELS_OUT, 'codebert_head.pt'))

    print('\nTEST RESULTS (threshold 0.5)')
    print(f"{'Model':<48}{'Acc':>7}{'Prec':>7}{'Rec':>7}{'F1':>7}{'AUC':>7}")
    for k, v in overall.items():
        print(f"{k:<48}{v['accuracy']:>7.3f}{v['precision']:>7.3f}{v['recall']:>7.3f}{v['f1']:>7.3f}{v['auc']:>7.3f}")
    print(f'\nBest weights on validation: ensemble RF/NN {best_ens}, fusion {best_fus}')
    print(f'Live weights {LIVE_FUSION} ranked {live_rank} of {len(fus_rows)} combinations on validation')
    print(f'\nModels saved to {MODELS_OUT}\nResults saved to {RESULTS}')


if __name__ == '__main__':
    main()
