# ═══════════════════════════════════════════════
#  BUGBEAT — main.py
#  FastAPI ML service — port 5000
#  Endpoints:
#    GET  /health
#    POST /complexity
#    POST /train
# ═══════════════════════════════════════════════

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from contextlib import asynccontextmanager
import asyncio
import hmac
import os

from extractor import extract_features, extract_per_function, get_line_risk_map
from generic_extractor import extract_features_generic, extract_per_function_generic, detect_language
from model     import get_model, score_to_risk, risk_to_beat_intensity
from codebert  import get_analyzer
from fusion    import fuse_scores, get_combiner, get_spec
from parse_features import parse_features

# ── Startup: preload models ────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    print('[Codebeat ML] Starting up...')
    # Load ML ensemble
    model = get_model()
    print(f'[Codebeat ML] Ensemble model: {"trained" if model.trained else "heuristic mode"}')
    # Load CodeBERT in background (heavy, ~500MB)
    loop = asyncio.get_event_loop()
    loop.run_in_executor(None, _load_codebert)
    yield
    print('[Codebeat ML] Shutting down.')

def _load_codebert():
    analyzer = get_analyzer()
    analyzer.load()

app = FastAPI(
    title='Codebeat ML Service',
    description='Code complexity analysis using RF + NN + CodeBERT',
    version='1.0.0',
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=['http://localhost:3000', 'http://localhost:5500',
                   'http://127.0.0.1:5500', '*'],
    allow_methods=['*'],
    allow_headers=['*'],
)

# ── Shared key ─────────────────────────────────
# When ML_API_KEY is set (on Cloud Run), every endpoint except /health
# needs the same key in the x-api-key header. Only the BugBeat backend has
# it, so nobody else can use the service or start /train. Without the
# variable (running locally) everything stays open as before.
ML_API_KEY = os.environ.get('ML_API_KEY', '')

@app.middleware('http')
async def require_api_key(request: Request, call_next):
    if ML_API_KEY and request.url.path != '/health':
        sent = request.headers.get('x-api-key', '')
        if not hmac.compare_digest(sent, ML_API_KEY):
            return JSONResponse(status_code=401, content={'detail': 'Missing or wrong API key.'})
    return await call_next(request)

# ── Request/Response models ────────────────────
class ComplexityRequest(BaseModel):
    code: str
    lang: str = 'auto'
    use_codebert: bool = True

class TrainRequest(BaseModel):
    data_path: str = None
    epochs: int = 50
    batch_size: int = 64

# ── Health check ───────────────────────────────
@app.get('/health')
def health():
    model    = get_model()
    analyzer = get_analyzer()
    return {
        'status':           'ok',
        'service':          'Codebeat ML',
        'ensemble_trained': model.trained,
        'codebert_loaded':  analyzer.loaded,
        'codebert_head':    analyzer.head_trained if analyzer.loaded else False,
        'codebert_finetuned': analyzer.finetuned if analyzer.loaded else False,
        'model_version':    model.version,
        'feature_count':    len(model.keys),
        'learned_fusion':   get_combiner() is not None,
        'fusion_v2_2':      get_spec() is not None
    }

# ── POST /complexity ───────────────────────────
# Scores the code's defect risk using the ML ensemble, CodeBERT and complexity metrics.
@app.post('/complexity')
async def analyze_complexity(req: ComplexityRequest):
    if not req.code or not req.code.strip():
        raise HTTPException(status_code=400, detail='Code is empty.')

    code = req.code
    # Blank lines are not code, so they are left out of the scoring: adding
    # or removing empty lines does not change the size features, the
    # CodeBERT score or the final risk. Line-level results below still use
    # the original line numbers.
    scored_code = '\n'.join(line for line in code.split('\n') if line.strip())

    # 1. Extract static features
    # radon (extractor.py) parses a real Python AST, so it stays the
    # precise path for Python. It can't parse any other language, so
    # everything else goes through generic_extractor.py's lizard-based
    # multi-language path instead (plus a javalang AST for Java).
    lang = (req.lang or 'auto').lower()
    if lang == 'auto':
        lang = detect_language(scored_code)

    if lang == 'python':
        features     = extract_features(scored_code)
        per_function = extract_per_function(code)
    else:
        features     = extract_features_generic(scored_code, lang)
        per_function = extract_per_function_generic(code, lang)

    # Model v2 also reads whether the code parses (tree-sitter, all 8
    # languages). Older models ignore these two features.
    features.update(parse_features(scored_code, lang))

    line_risk = get_line_risk_map(code, per_function)

    # 2. Ensemble model prediction (RF + NN)
    model         = get_model()
    model_result  = model.predict(features)
    ensemble_score= model_result['ensemble_score']

    # 3. CodeBERT semantic analysis
    # Without a CodeBERT score (not loaded yet, or switched off) the fusion
    # falls back to the RF/NN ensemble score on its own.
    # Model v2.2 reads long code in overlapping 512-token windows.
    codebert        = None
    codebert_chunks = []
    if req.use_codebert:
        analyzer = get_analyzer()
        if analyzer.loaded:
            codebert = analyzer.predict_windows(scored_code)
            if codebert is not None:
                codebert_chunks = analyzer.predict_per_chunk(code)

    # 4. Fuse all results
    result = fuse_scores(
        model_result    = model_result,
        codebert        = codebert,
        features        = features,
        per_function    = per_function,
        line_risk_map   = line_risk,
        codebert_chunks = codebert_chunks,
        lang            = lang
    )

    # 5. Add raw model scores to response
    result['model_scores']   = model_result
    result['language_used']  = lang
    result['features']     = {
        'loc':             features.get('loc', 0),
        'cc_max':          features.get('cc_max', 0),
        'cc_avg':          round(features.get('cc_avg', 0), 2),
        'maintainability': round(features.get('maintainability', 0), 1),
        'h_bugs':          round(features.get('h_bugs', 0), 3),
        'nested_blocks':   features.get('nested_blocks', 0),
        'num_functions':   features.get('num_functions', 0),
        'structure_parser': features.get('structure_parser', 'radon'),
        'parse_ok':        int(features.get('parse_ok', 1)),
        'parse_errors':    int(features.get('parse_errors', 0)),
    }

    return result


# ── POST /train ────────────────────────────────
@app.post('/train')
async def trigger_training(req: TrainRequest):
    """Trigger model training. Runs in background."""
    import os, subprocess, sys
    # Retrains on ml-data/codenet_sample.jsonl; new models are written to
    # ml-data/models_codenet and copied into models/ by hand after review.
    here = os.path.dirname(os.path.abspath(__file__))
    subprocess.Popen([sys.executable, 'train.py'], cwd=here)
    return {'status': 'Training started in background. Check server logs.'}


# ── Run ────────────────────────────────────────
if __name__ == '__main__':
    import uvicorn
    uvicorn.run('main:app', host='0.0.0.0', port=5000, reload=True)