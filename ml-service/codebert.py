# ═══════════════════════════════════════════════
#  BUGBEAT — codebert.py
#  CodeBERT semantic analysis.
#
#  Model v2: models/codebert_finetuned holds the fully
#  fine-tuned CodeBERT encoder and its tokenizer, and
#  models/codebert_head.pt the classification head trained
#  with it. The head reads the [CLS] embedding and outputs
#  the probability that the code has an error.
#
#  Model v2.2 also scores long code in overlapping
#  512-token windows (predict_windows).
#
#  Without the fine-tuned folder, the base
#  microsoft/codebert-base encoder is used with the head
#  (the v1 setup), or the embedding norm when no head exists.
# ═══════════════════════════════════════════════

import os
import torch
import torch.nn as nn
import numpy as np
from transformers import AutoTokenizer, AutoModel

MODEL_NAME     = 'microsoft/codebert-base'
HIDDEN_DIM     = 768   # CodeBERT output dimension
MODEL_DIR      = os.path.join(os.path.dirname(__file__), 'models')
FINETUNED_DIR  = os.path.join(MODEL_DIR, 'codebert_finetuned')
HEAD_PATH      = os.path.join(MODEL_DIR, 'codebert_head.pt')
MAX_TOKENS     = 512


class CodeBERTClassifier(nn.Module):
    """Classification head on top of the CodeBERT [CLS] embedding."""
    def __init__(self, hidden_dim: int = HIDDEN_DIM):
        super().__init__()
        self.classifier = nn.Sequential(
            nn.Linear(hidden_dim, 256),
            nn.ReLU(),
            nn.Dropout(0.2),
            nn.Linear(256, 64),
            nn.ReLU(),
            nn.Linear(64, 1),
            nn.Sigmoid()
        )

    def forward(self, embeddings):
        return self.classifier(embeddings)


class CodeBERTAnalyzer:
    def __init__(self):
        self.tokenizer = None
        self.bert_model = None
        self.head = None
        self.loaded = False
        self.head_trained = False
        self.finetuned = False

    def load(self):
        """Lazy-load CodeBERT — only loads when first needed."""
        if self.loaded:
            return
        try:
            self.finetuned = os.path.isdir(FINETUNED_DIR)
            source = FINETUNED_DIR if self.finetuned else MODEL_NAME
            print(f'[CodeBERT] Loading {"fine-tuned model" if self.finetuned else MODEL_NAME}...')
            self.tokenizer = AutoTokenizer.from_pretrained(source)
            self.bert_model = AutoModel.from_pretrained(source)
            self.bert_model.eval()

            self.head = CodeBERTClassifier(self.bert_model.config.hidden_size)
            if os.path.exists(HEAD_PATH):
                self.head.load_state_dict(torch.load(HEAD_PATH, map_location='cpu'))
                self.head_trained = True
                print('[CodeBERT] Classification head loaded.')
            else:
                print('[CodeBERT] No trained head found — using embedding norm.')
            self.head.eval()
            self.loaded = True
            print('[CodeBERT] Ready.')
        except Exception as e:
            print(f'[CodeBERT] Load failed: {e}')
            self.loaded = False

    def get_embedding(self, code: str) -> torch.Tensor:
        """Returns the [CLS] embedding of the code (1 x 768)."""
        tokens = self.tokenizer(
            code,
            return_tensors='pt',
            max_length=MAX_TOKENS,
            truncation=True
        )
        with torch.no_grad():
            output = self.bert_model(**tokens)
        return output.last_hidden_state[:, 0, :]

    def predict(self, code: str) -> dict:
        """
        Returns the CodeBERT error probability for the code.
        If the head is not trained, uses the embedding norm as a proxy.
        """
        if not self.loaded:
            return {'codebert_score': None, 'source': 'unavailable'}

        try:
            emb = self.get_embedding(code)
        except Exception as e:
            print(f'[CodeBERT] Embedding error: {e}')
            return {'codebert_score': None, 'source': 'error'}

        if self.head_trained:
            try:
                with torch.no_grad():
                    score = float(self.head(emb).squeeze())
                return {'codebert_score': round(score, 4),
                        'source': 'finetuned' if self.finetuned else 'trained_head'}
            except Exception as e:
                print(f'[CodeBERT] Prediction error: {e}')
                return {'codebert_score': None, 'source': 'error'}

        # Fallback: L2 norm of the embedding as a complexity proxy
        norm = float(np.linalg.norm(emb.squeeze().numpy()))
        return {'codebert_score': round(min(norm / 30.0, 1.0), 4), 'source': 'embedding_norm'}

    def predict_windows(self, code: str, window: int = 510, step: int = 255, batch: int = 8):
        """
        Model v2.2: scores the code in overlapping windows of `window` tokens
        (plus the two special tokens), `step` tokens apart, so code past
        CodeBERT's 512-token limit is read too. The first window is exactly
        the first 512 tokens, the input CodeBERT was trained on.

        Returns {'first', 'window_max', 'window_mean', 'n_tokens', 'n_windows'},
        or None when CodeBERT or its trained head is not available.
        """
        if not self.loaded or not self.head_trained:
            return None
        try:
            body = self.tokenizer(code, add_special_tokens=False)['input_ids']
            starts = list(range(0, max(len(body) - window, 0) + 1, step))
            if starts[-1] + window < len(body):
                starts.append(len(body) - window)       # the last window ends at the last token
            cls, sep, pad = self.tokenizer.cls_token_id, self.tokenizer.sep_token_id, self.tokenizer.pad_token_id
            seqs = [[cls] + body[s:s + window] + [sep] for s in starts]
            scores = []
            with torch.no_grad():
                for i in range(0, len(seqs), batch):
                    part = seqs[i:i + batch]
                    width = max(len(q) for q in part)
                    ids = torch.full((len(part), width), pad, dtype=torch.long)
                    mask = torch.zeros((len(part), width), dtype=torch.long)
                    for j, q in enumerate(part):
                        ids[j, :len(q)] = torch.tensor(q)
                        mask[j, :len(q)] = 1
                    cls_emb = self.bert_model(input_ids=ids, attention_mask=mask).last_hidden_state[:, 0, :]
                    scores += self.head(cls_emb).squeeze(-1).tolist()
            return {
                'first':       round(scores[0], 4),
                'window_max':  round(max(scores), 4),
                'window_mean': round(sum(scores) / len(scores), 4),
                'n_tokens':    len(body) + 2,
                'n_windows':   len(scores),
            }
        except Exception as e:
            print(f'[CodeBERT] Window scoring error: {e}')
            return None

    def predict_per_chunk(self, code: str, chunk_size: int = 20) -> list:
        """
        Splits the code into line chunks and predicts per chunk.
        Returns a list of { start_line, end_line, codebert_score }.
        """
        if not self.loaded:
            return []

        lines = code.split('\n')
        results = []

        for start in range(0, len(lines), chunk_size):
            end = min(start + chunk_size, len(lines))
            chunk = '\n'.join(lines[start:end])
            if not chunk.strip():
                continue
            pred = self.predict(chunk)
            if pred['codebert_score'] is None:
                continue
            results.append({
                'start_line': start + 1,
                'end_line': end,
                'codebert_score': pred['codebert_score']
            })

        return results


# Singleton
_analyzer = None


def get_analyzer() -> CodeBERTAnalyzer:
    global _analyzer
    if _analyzer is None:
        _analyzer = CodeBERTAnalyzer()
    return _analyzer
