from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional, Dict, Any, List
import pandas as pd
import numpy as np
import os
import uuid
import json
import tempfile
import shutil
import hmac
import base64
from pathlib import Path

MAX_ROWS = int(os.getenv("MAX_DATASET_ROWS", "1000000"))
MAX_COLUMNS = int(os.getenv("MAX_DATASET_COLUMNS", "200"))

app = FastAPI(title="UDA Analysis Service", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in os.getenv("FRONTEND_URL", "http://localhost:5173").split(",") if origin.strip()],
    allow_methods=["*"],
    allow_headers=["*"],
)

def verify_internal_service_token(token: Optional[str]) -> None:
    expected = os.getenv("PYTHON_SERVICE_TOKEN")
    if not expected:
        raise HTTPException(status_code=503, detail="Internal service authentication is not configured")
    if not token or not hmac.compare_digest(token, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")

# ─── Request Models ────────────────────────────────────────────────────────────

class AnalyzeRequest(BaseModel):
    filePath: str
    format: str
    datasetId: str

class CleanRequest(BaseModel):
    filePath: str
    operations: Dict[str, Any]
    datasetId: str
    preview: bool = False

class InsightsRequest(BaseModel):
    filePath: str
    summaryData: Dict[str, Any]
    datasetId: str


async def save_upload(upload: UploadFile) -> str:
    suffix = Path(upload.filename or '').suffix
    temp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    try:
        with temp:
            while chunk := await upload.read(1024 * 1024):
                temp.write(chunk)
    finally:
        await upload.close()
    return temp.name

# ─── Helpers ───────────────────────────────────────────────────────────────────

def normalize_file_path(file_path: str) -> str:
    """
    BUG FIX: الكود القديم كان ممكن يرجع path مش موجود من غير ما يعمل raise.
    دلوقتي بيعمل check صريح في الآخر.
    """
    # 1. جرب relative path من جنب backend
    p = Path(file_path)
    if not p.is_absolute():
        backend_root = Path(__file__).resolve().parent.parent
        candidate = backend_root / file_path
        if candidate.exists():
            return str(candidate.resolve())

    # 2. جرب تصليح الـ backslashes (Windows paths)
    normalized = Path(str(file_path).replace('\\', os.sep))
    if normalized.exists():
        return str(normalized.resolve())

    # 3. جرب الـ path كما هو
    if p.exists():
        return str(p.resolve())

    raise FileNotFoundError(f"File not found: {file_path}")


def load_dataframe(file_path: str, fmt: str) -> pd.DataFrame:
    fmt = fmt.lower().strip('.')  # BUG FIX: strip dots عشان ممكن يجي ".csv" بدل "csv"
    if fmt == 'csv':
        return pd.read_csv(file_path, low_memory=False)
    elif fmt in ('xlsx', 'xls'):
        return pd.read_excel(file_path)
    elif fmt == 'tsv':
        return pd.read_csv(file_path, sep='\t', low_memory=False)
    elif fmt == 'json':
        return pd.read_json(file_path)
    else:
        raise ValueError(f"Unsupported format: {fmt}")


def validate_dataframe_shape(df: pd.DataFrame) -> None:
    rows, cols = df.shape
    if rows > MAX_ROWS:
        raise ValueError(f"Dataset exceeds the {MAX_ROWS:,} row limit")
    if cols > MAX_COLUMNS:
        raise ValueError(f"Dataset exceeds the {MAX_COLUMNS:,} column limit")


def detect_column_type(series: pd.Series) -> str:
    """
    BUG FIX: الكود القديم كان بيعمل pd.to_datetime على sample
    بدون errors='coerce' فكان بيعمل crash على columns مش dates.
    كمان كان ممكن يصنف columns رقمية كـ datetime.
    """
    if pd.api.types.is_bool_dtype(series):
        return 'boolean'
    if pd.api.types.is_numeric_dtype(series):
        return 'numeric'
    if pd.api.types.is_datetime64_any_dtype(series):
        return 'datetime'

    # جرب detect datetime من strings
    sample = series.dropna().head(100)
    if len(sample) > 0:
        try:
            converted = pd.to_datetime(sample, infer_datetime_format=True, errors='coerce')
            # BUG FIX: لازم اغلبية القيم تتحول فعلاً مش بس واحدة
            success_rate = converted.notna().sum() / max(len(converted), 1)
            if success_rate > 0.8:
                unique_ratio = series.nunique() / max(len(series), 1)
                if unique_ratio < 0.95:
                    return 'datetime'
        except Exception:
            pass

    unique_ratio = series.nunique() / max(len(series), 1)
    if unique_ratio < 0.05 or series.nunique() <= 20:
        return 'categorical'
    return 'text'


def detect_outliers_iqr(series: pd.Series) -> int:
    if not pd.api.types.is_numeric_dtype(series):
        return 0
    clean = series.dropna()
    if len(clean) < 4:
        return 0
    Q1 = clean.quantile(0.25)
    Q3 = clean.quantile(0.75)
    IQR = Q3 - Q1
    if IQR == 0:
        return 0
    outliers = ((clean < Q1 - 1.5 * IQR) | (clean > Q3 + 1.5 * IQR)).sum()
    return int(outliers)


def compute_health_score(df: pd.DataFrame, issues: list) -> int:
    score = 100
    total_cells = df.shape[0] * df.shape[1]
    if total_cells == 0:
        return 0

    missing_rate = df.isnull().sum().sum() / total_cells
    score -= min(30, int(missing_rate * 100))

    dup_rate = df.duplicated().sum() / max(len(df), 1)
    score -= min(20, int(dup_rate * 100))

    outlier_count = sum(i.get('count', 0) for i in issues if i.get('type') == 'outlier')
    outlier_rate = outlier_count / max(len(df), 1)
    score -= min(15, int(outlier_rate * 50))

    # BUG FIX إضافة: خصم على high-cardinality text columns (مؤشر بيانات dirty)
    text_cols = [c for c in df.columns if df[c].dtype == object]
    if len(text_cols) > len(df.columns) * 0.7:
        score -= 5

    return max(0, min(100, score))


# ─── Visualization Builder ─────────────────────────────────────────────────────

def is_id_column(name: str, series: pd.Series) -> bool:
    """يكشف لو الـ column ده ID أو index مش مفيد للـ visualization"""
    name_lower = name.lower()
    id_keywords = ['id', 'index', 'idx', 'key', 'uuid', 'guid', 'code', 'no', 'num', 'number', 'ref']
    if any(name_lower == k or name_lower.endswith(f'_{k}') or name_lower.startswith(f'{k}_') for k in id_keywords):
        return True
    # لو unique values == عدد الصفوف تقريباً، غالباً ID
    unique_ratio = series.nunique() / max(len(series), 1)
    if unique_ratio > 0.95 and series.nunique() > 20:
        return True
    return False


def smart_scatter_pairs(df: pd.DataFrame, meaningful_numeric: list) -> list:
    """يختار أفضل أزواج للـ scatter plot بناءً على الـ correlation"""
    if len(meaningful_numeric) < 2:
        return []
    try:
        sub = df[[c["name"] for c in meaningful_numeric]].select_dtypes(include=[np.number])
        corr = sub.corr().abs()
        pairs = []
        cols  = list(corr.columns)
        for i in range(len(cols)):
            for j in range(i + 1, len(cols)):
                v = corr.iloc[i, j]
                if not np.isnan(v):
                    pairs.append((cols[i], cols[j], float(v)))
        # رتب: الأعلى correlation أولاً (علاقة واضحة)، بس مش 1.0 (نفس الـ column)
        pairs.sort(key=lambda x: x[2] if x[2] < 0.99 else -1, reverse=True)
        return pairs
    except Exception:
        return []


def build_visualizations(df: pd.DataFrame, columns: list, quality: dict, rows: int, cols: int) -> dict:
    """
    Visualization ذكية:
    - بتشيل ID columns تلقائياً
    - بتختار أفضل أزواج scatter بناءً على correlation
    - histogram labels مفهومة (أرقام مختصرة)
    - بتركز على الـ columns المفيدة فعلاً
    """
    BAR_COLORS = ['#0ea5e9', '#d946ef', '#10b981', '#f59e0b', '#6366f1',
                  '#ec4899', '#14b8a6', '#f97316', '#8b5cf6', '#06b6d4']

    all_numeric = [c for c in columns if c["type"] == "numeric"]
    cat_cols    = [c for c in columns if c["type"] == "categorical"]
    dt_cols     = [c for c in columns if c["type"] == "datetime"]

    # ── شيل الـ ID columns من الـ numeric ──────────────────────────────────
    meaningful_numeric = [
        c for c in all_numeric
        if not is_id_column(c["name"], df[c["name"]])
    ]
    # لو كل الـ numeric اتشالت (مثلاً dataset فيها ID بس)، خد اللي عندك
    if not meaningful_numeric:
        meaningful_numeric = all_numeric

    viz = {"charts": []}

    # ── 1. Histograms — بس للـ columns المفيدة ─────────────────────────────
    for nc in meaningful_numeric[:4]:
        col_data = df[nc["name"]].dropna()
        if len(col_data) < 2:
            continue
        try:
            n_bins   = min(12, max(5, len(col_data.unique())))
            hist, edges = np.histogram(col_data, bins=n_bins)

            # Format labels بشكل مفهوم
            def fmt(v):
                if abs(v) >= 1_000_000: return f"{v/1_000_000:.1f}M"
                if abs(v) >= 1_000:     return f"{v/1_000:.1f}K"
                return f"{v:.1f}"

            viz["charts"].append({
                "id":     f"hist_{nc['name']}",
                "type":   "histogram",
                "column": nc["name"],
                "title":  f"Distribution of {nc['name']}",
                "data":   [
                    {"bin": fmt(edges[i]), "count": int(hist[i])}
                    for i in range(len(hist))
                    if int(hist[i]) > 0  # شيل الـ bins الفاضية
                ],
            })
        except Exception:
            pass

    # ── 2. Bar Charts — Categorical ────────────────────────────────────────
    for cc in cat_cols[:4]:
        vc = df[cc["name"]].value_counts().head(10)
        if len(vc) == 0:
            continue
        viz["charts"].append({
            "id":     f"bar_{cc['name']}",
            "type":   "bar",
            "column": cc["name"],
            "title":  f"Top Categories in {cc['name']}",
            "data":   [
                {"name": str(k), "value": int(v), "color": BAR_COLORS[i % len(BAR_COLORS)]}
                for i, (k, v) in enumerate(vc.items())
            ],
        })

    # ── 3. Scatter Plots — أذكى اختيار للأزواج ────────────────────────────
    best_pairs = smart_scatter_pairs(df, meaningful_numeric)
    for c1, c2, corr_val in best_pairs[:2]:
        try:
            sample_df = df[[c1, c2]].dropna().head(300)
            if len(sample_df) < 5:
                continue
            corr_label = "Strong" if corr_val > 0.7 else "Moderate" if corr_val > 0.4 else "Weak"
            viz["charts"].append({
                "id":        f"scatter_{c1}_{c2}",
                "type":      "scatter",
                "columns":   [c1, c2],
                "title":     f"{c1} vs {c2}",
                "subtitle":  f"{corr_label} correlation ({corr_val:.2f})",
                "data":      [
                    {"x": round(float(r[c1]), 4), "y": round(float(r[c2]), 4)}
                    for _, r in sample_df.iterrows()
                ],
            })
        except Exception:
            pass

    # ── 4. Box Plots — للـ meaningful columns فقط ─────────────────────────
    for nc in meaningful_numeric[:4]:
        col_data = df[nc["name"]].dropna()
        if len(col_data) < 4:
            continue
        try:
            Q1  = float(col_data.quantile(0.25))
            Q3  = float(col_data.quantile(0.75))
            IQR = Q3 - Q1
            viz["charts"].append({
                "id":     f"box_{nc['name']}",
                "type":   "boxplot",
                "column": nc["name"],
                "title":  f"Box Plot — {nc['name']}",
                "data": {
                    "min":          round(float(col_data.min()), 4),
                    "q1":           round(Q1, 4),
                    "median":       round(float(col_data.median()), 4),
                    "q3":           round(Q3, 4),
                    "max":          round(float(col_data.max()), 4),
                    "mean":         round(float(col_data.mean()), 4),
                    "lowerFence":   round(max(float(col_data.min()), Q1 - 1.5 * IQR), 4),
                    "upperFence":   round(min(float(col_data.max()), Q3 + 1.5 * IQR), 4),
                    "outlierCount": detect_outliers_iqr(col_data),
                },
            })
        except Exception:
            pass

    # ── 5. Line Chart — Time Series ────────────────────────────────────────
    for dt_col in dt_cols[:2]:
        try:
            dt_series = pd.to_datetime(df[dt_col["name"]], errors='coerce').dropna()
            if len(dt_series) < 2:
                continue
            trend = dt_series.dt.to_period('M').value_counts().sort_index().tail(36)
            viz["charts"].append({
                "id":     f"line_{dt_col['name']}",
                "type":   "line",
                "column": dt_col["name"],
                "title":  f"Monthly Trend — {dt_col['name']}",
                "data":   [{"date": str(k), "records": int(v)} for k, v in trend.items()],
            })
        except Exception:
            pass

    # ── 6. Pie Chart — Completeness ────────────────────────────────────────
    total_cells   = int(rows * cols)
    total_missing = int(quality["totalMissing"])
    total_valid   = max(0, total_cells - total_missing)
    viz["charts"].append({
        "id":    "pie_completeness",
        "type":  "pie",
        "title": "Data Completeness",
        "data":  [
            {"name": "Valid Cells",   "value": total_valid,   "fill": "#10b981"},
            {"name": "Missing Cells", "value": total_missing, "fill": "#ef4444"},
        ],
    })

    # ── 7. Correlation Heatmap — بس meaningful columns ────────────────────
    meaningful_names = [c["name"] for c in meaningful_numeric]
    num_df = df[meaningful_names].select_dtypes(include=[np.number]) if meaningful_names else pd.DataFrame()
    if num_df.shape[1] >= 2:
        try:
            corr      = num_df.corr(min_periods=5).round(3)
            cols_list = list(corr.columns)[:8]
            corr_data = [
                {"x": c, "y": r, "value": float(corr.loc[r, c])}
                for r in cols_list
                for c in cols_list
                if not np.isnan(corr.loc[r, c])
            ]
            if corr_data:
                viz["correlation"] = {"columns": cols_list, "data": corr_data}
        except Exception:
            pass

    # ── 8. Cumulative Distribution — Categorical ───────────────────────────
    for cc in cat_cols[:2]:
        try:
            vc      = df[cc["name"]].value_counts()
            top     = vc.head(8)
            other   = vc.iloc[8:].sum()
            total   = int(vc.sum())
            running = 0
            cum_data = []
            for k, v in top.items():
                running += int(v)
                cum_data.append({
                    "name":       str(k),
                    "count":      int(v),
                    "cumulative": round(running / total * 100, 1),
                })
            if other > 0:
                running += int(other)
                cum_data.append({
                    "name":       "Other",
                    "count":      int(other),
                    "cumulative": round(running / total * 100, 1),
                })
            viz["charts"].append({
                "id":     f"cumulative_{cc['name']}",
                "type":   "cumulative",
                "column": cc["name"],
                "title":  f"Cumulative Distribution — {cc['name']}",
                "data":   cum_data,
            })
        except Exception:
            pass

    # ── 9. Missing Values Overview ─────────────────────────────────────────
    missing_cols = [c for c in columns if c["nullCount"] > 0]
    if missing_cols:
        viz["charts"].append({
            "id":     "missing_overview",
            "type":   "bar",
            "column": "Missing Values Overview",
            "title":  "Missing Values by Column (%)",
            "data":   [
                {"name": c["name"], "value": round(c["nullPercent"], 2), "color": "#f59e0b"}
                for c in sorted(missing_cols, key=lambda x: x["nullPercent"], reverse=True)[:12]
            ],
        })

    return viz


# ─── Endpoints ─────────────────────────────────────────────────────────────────

@app.get("/health")
def health():
    return {"status": "ok", "service": "uda-python"}


@app.post("/analyze")
async def analyze(
    file: UploadFile = File(...),
    format: str = Form(...),
    datasetId: str = Form(...),
    internal_token: Optional[str] = Header(default=None, alias="x-internal-service-token"),
):
    verify_internal_service_token(internal_token)
    temp_path = await save_upload(file)
    try:
        df = load_dataframe(temp_path, format)
        validate_dataframe_shape(df)
        rows, cols = df.shape

        # ── Column analysis ───────────────────────────────────────────────────
        columns = []
        for col in df.columns:
            series   = df[col]
            col_type = detect_column_type(series)
            null_count = int(series.isnull().sum())
            null_pct   = round(null_count / max(rows, 1) * 100, 3)
            unique     = int(series.nunique())
            sample     = [str(v) for v in series.dropna().head(3).tolist()]

            col_info = {
                "name":         str(col),
                "type":         col_type,
                "nullCount":    null_count,
                "nullPercent":  null_pct,
                "uniqueCount":  unique,
                "sample":       sample,
            }

            if col_type == 'numeric':
                clean = series.dropna()
                if len(clean) > 0:
                    col_info["min"]    = round(float(clean.min()), 4)
                    col_info["max"]    = round(float(clean.max()), 4)
                    col_info["mean"]   = round(float(clean.mean()), 4)
                    col_info["median"] = round(float(clean.median()), 4)
                    col_info["std"]    = round(float(clean.std()), 4)
                    # BUG FIX إضافة: skewness مفيد للـ data quality
                    try:
                        col_info["skewness"] = round(float(clean.skew()), 4)
                    except Exception:
                        pass

            columns.append(col_info)

        # ── Quality issues ────────────────────────────────────────────────────
        issues = []

        for col_info in columns:
            if col_info["nullCount"] > 0:
                severity = "high" if col_info["nullPercent"] > 5 else \
                           "medium" if col_info["nullPercent"] > 1 else "low"
                issues.append({
                    "type":        "missing",
                    "column":      col_info["name"],
                    "count":       col_info["nullCount"],
                    "severity":    severity,
                    "description": f"{col_info['nullPercent']}% of '{col_info['name']}' values are missing",
                })

        dup_count = int(df.duplicated().sum())
        if dup_count > 0:
            severity = "high"   if dup_count / rows > 0.05 else \
                       "medium" if dup_count / rows > 0.01 else "low"
            issues.append({
                "type":        "duplicate",
                "count":       dup_count,
                "severity":    severity,
                "description": f"{dup_count} exact duplicate rows found",
            })

        for col in df.columns:
            if pd.api.types.is_numeric_dtype(df[col]):
                oc = detect_outliers_iqr(df[col])
                if oc > 0:
                    issues.append({
                        "type":        "outlier",
                        "column":      str(col),
                        "count":       oc,
                        "severity":    "low" if oc / rows < 0.01 else "medium",
                        "description": f"{oc} outlier values in '{col}' (IQR method)",
                    })

        health_score = compute_health_score(df, issues)

        type_counts = {}
        for c in columns:
            type_counts[c["type"]] = type_counts.get(c["type"], 0) + 1

        summary = {
            "rowCount":        rows,
            "columnCount":     cols,
            "columns":         columns,
            "typeDistribution": type_counts,
            "format":          format,
            "fileSize":        os.path.getsize(temp_path),
            "memoryUsage":     int(df.memory_usage(deep=True).sum()),
        }

        quality = {
            "healthScore":     health_score,
            "issues":          issues,
            "totalMissing":    sum(i["count"] for i in issues if i["type"] == "missing"),
            "totalDuplicates": dup_count,
            "totalOutliers":   sum(i["count"] for i in issues if i["type"] == "outlier"),
            "missingByColumn": [
                {"name": c["name"], "pct": c["nullPercent"], "count": c["nullCount"]}
                for c in columns if c["nullCount"] > 0
            ],
            "issueDistribution": [
                {"name": "Missing",    "value": sum(i["count"] for i in issues if i["type"] == "missing"),    "fill": "#f59e0b"},
                {"name": "Duplicates", "value": dup_count,                                                     "fill": "#ef4444"},
                {"name": "Outliers",   "value": sum(i["count"] for i in issues if i["type"] == "outlier"),    "fill": "#f97316"},
            ],
        }

        viz = build_visualizations(df, columns, quality, rows, cols)

        return {"summary": summary, "quality": quality, "visualization": viz}

    except ValueError as e:
        status = 413 if "exceeds the" in str(e) else 400
        raise HTTPException(status_code=status, detail=str(e))
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(temp_path)


def quick_health_score(df: pd.DataFrame) -> int:
    issues = []
    for col in df.columns:
        if pd.api.types.is_numeric_dtype(df[col]):
            oc = detect_outliers_iqr(df[col])
            if oc > 0:
                issues.append({"type": "outlier", "count": oc})
    return compute_health_score(df, issues)


def safe_json_value(v: Any) -> Any:
    if v is None:
        return None
    if isinstance(v, (np.floating, float)):
        if np.isnan(v) or np.isinf(v):
            return None
        return round(float(v), 4)
    if isinstance(v, (np.integer, int)):
        return int(v)
    if isinstance(v, (np.bool_, bool)):
        return bool(v)
    return str(v)


@app.post("/clean")
async def clean(
    file: UploadFile = File(...),
    operations: str = Form(...),
    datasetId: str = Form(...),
    format: str = Form(...),
    internal_token: Optional[str] = Header(default=None, alias="x-internal-service-token"),
):
    verify_internal_service_token(internal_token)
    temp_path = await save_upload(file)
    try:
        ops = json.loads(operations)
        df  = load_dataframe(temp_path, format)
        validate_dataframe_shape(df)

        original_rows = len(df)
        original_cols = len(df.columns)
        health_score_before = quick_health_score(df)
        applied = []

        # ── Fill missing values ───────────────────────────────────────────────
        fill_ops = ops.get("fillMissing", {})
        for col, method in fill_ops.items():
            if col not in df.columns:
                continue
            before = int(df[col].isnull().sum())
            if before == 0:
                continue   # BUG FIX: skip لو مفيش missing أصلاً

            if method == "mean" and pd.api.types.is_numeric_dtype(df[col]):
                df[col] = df[col].fillna(df[col].mean())
            elif method == "median" and pd.api.types.is_numeric_dtype(df[col]):
                df[col] = df[col].fillna(df[col].median())
            elif method == "mode":
                mode_val = df[col].mode()
                if len(mode_val) > 0:
                    df[col] = df[col].fillna(mode_val[0])
            elif method == "drop":
                df = df.dropna(subset=[col])
            elif method == "forward_fill":   # BUG FIX إضافة: طريقة مفيدة جديدة
                df[col] = df[col].ffill()
            elif method == "backward_fill":  # BUG FIX إضافة
                df[col] = df[col].bfill()
            elif isinstance(method, (str, int, float)):
                df[col] = df[col].fillna(method)

            after = int(df[col].isnull().sum())
            applied.append({
                "op":      f"fill_missing.{col}",
                "before":  before,
                "after":   after,
                "changed": before - after,
            })

        # ── Remove duplicates ─────────────────────────────────────────────────
        if ops.get("removeDuplicates"):
            before = len(df)
            df = df.drop_duplicates()
            applied.append({
                "op":      "remove_duplicates",
                "before":  before,
                "after":   len(df),
                "changed": before - len(df),
            })

        # ── Outlier handling ──────────────────────────────────────────────────
        outlier_ops = ops.get("outliers", {})
        for col, method in outlier_ops.items():
            if col not in df.columns or not pd.api.types.is_numeric_dtype(df[col]):
                continue
            Q1    = df[col].quantile(0.25)
            Q3    = df[col].quantile(0.75)
            IQR   = Q3 - Q1
            if IQR == 0:   # BUG FIX: لو IQR == 0 مفيش outliers بالـ IQR method
                continue
            lower  = Q1 - 1.5 * IQR
            upper  = Q3 + 1.5 * IQR
            before = len(df)

            if method == "remove":
                df = df[(df[col] >= lower) & (df[col] <= upper)]
                applied.append({
                    "op":      f"remove_outliers.{col}",
                    "before":  before,
                    "after":   len(df),
                    "changed": before - len(df),
                })
            elif method == "cap":
                before_series = df[col].copy()
                df[col] = df[col].clip(lower, upper)
                changed = int((df[col] != before_series).sum())
                applied.append({
                    "op":      f"cap_outliers.{col}",
                    "before":  before,
                    "after":   len(df),
                    "changed": changed,
                })
            elif method == "winsorize":
                p05 = df[col].quantile(0.05)
                p95 = df[col].quantile(0.95)
                before_series = df[col].copy()
                df[col] = df[col].clip(p05, p95)
                changed = int((df[col] != before_series).sum())
                applied.append({
                    "op":      f"winsorize_outliers.{col}",
                    "before":  before,
                    "after":   len(df),
                    "changed": changed,
                })

        # ── Text operations ───────────────────────────────────────────────────
        text_ops = ops.get("text", {})
        for col, op_list in text_ops.items():
            if col not in df.columns:
                continue
            if isinstance(op_list, str):
                op_list = [op_list]
            changed = 0
            for op in op_list:
                original = df[col].copy()
                if op == "trim":
                    df[col] = df[col].astype(str).str.strip()
                elif op == "lowercase":
                    df[col] = df[col].astype(str).str.lower()
                elif op == "uppercase":
                    df[col] = df[col].astype(str).str.upper()
                elif op == "titlecase":
                    df[col] = df[col].astype(str).str.title()
                elif op == "remove_special":   # BUG FIX إضافة: تنظيف special chars
                    df[col] = df[col].astype(str).str.replace(r'[^\w\s]', '', regex=True)
                elif op == "remove_digits":    # BUG FIX إضافة
                    df[col] = df[col].astype(str).str.replace(r'\d+', '', regex=True)
                # BUG FIX: نحسب changed فعلاً بدل ما نبعت len(df) غلط
                changed += int((df[col] != original.astype(str)).sum())
            applied.append({"op": f"text.{col}", "changed": changed})

        # ── Drop empty columns ────────────────────────────────────────────────
        if ops.get("dropEmptyColumns"):
            empty_cols = [c for c in df.columns if df[c].isnull().all()]
            if empty_cols:
                df = df.drop(columns=empty_cols)
                applied.append({
                    "op":      "drop_empty_columns",
                    "dropped": empty_cols,
                    "count":   len(empty_cols),
                    "changed": len(empty_cols),
                })

        # ── Drop columns by name ──────────────────────────────────────────────
        # BUG FIX إضافة: feature مفيد مش موجود في الكود القديم
        drop_cols = ops.get("dropColumns", [])
        if drop_cols:
            valid_drops = [c for c in drop_cols if c in df.columns]
            if valid_drops:
                df = df.drop(columns=valid_drops)
                applied.append({
                    "op":      "drop_columns",
                    "dropped": valid_drops,
                    "count":   len(valid_drops),
                    "changed": len(valid_drops),
                })

        final_rows, final_cols = df.shape
        health_score_after = quick_health_score(df)
        result = {
            "applied":           applied,
            "rowsBefore":        original_rows,
            "rowsAfter":         final_rows,
            "colsBefore":        original_cols,
            "colsAfter":         final_cols,
            "rowsRemoved":       original_rows - final_rows,
            "colsRemoved":       original_cols - final_cols,
            "healthScoreBefore": health_score_before,
            "healthScoreAfter":  health_score_after,
        }

        if not ops.get("preview", False):
            clean_dir  = os.path.dirname(temp_path)
            clean_name = f"cleaned_{uuid.uuid4().hex[:8]}_{Path(file.filename or 'dataset').name}"
            clean_path = os.path.join(clean_dir, clean_name)

            suffix = Path(file.filename or '').suffix.lower()
            if suffix in ('.xlsx', '.xls'):
                df.to_excel(clean_path, index=False)
            else:
                df.to_csv(clean_path, index=False)

            result["cleanedFilePath"] = clean_path
            with open(clean_path, "rb") as cleaned_file:
                result["cleanedDataBase64"] = base64.b64encode(cleaned_file.read()).decode("ascii")
            result["cleanedFormat"] = suffix.lstrip(".") or "csv"
            result["preview"]         = df.head(10).replace({np.nan: None}).to_dict('records')
            # BUG FIX: to_dict كان بيبعت NaN وده مش valid JSON
        else:
            result["preview"]     = df.head(10).replace({np.nan: None}).to_dict('records')
            result["previewMode"] = True

        return result

    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"Invalid operations JSON: {e.msg}")
    except ValueError as e:
        status = 413 if "exceeds the" in str(e) else 400
        raise HTTPException(status_code=status, detail=str(e))
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(temp_path)


@app.post("/insights")
async def insights(
    file: UploadFile = File(...),
    summaryData: str = Form(...),
    datasetId: str = Form(...),
    internal_token: Optional[str] = Header(default=None, alias="x-internal-service-token"),
):
    verify_internal_service_token(internal_token)
    temp_path = await save_upload(file)
    try:
        summary = json.loads(summaryData)
        df = load_dataframe(temp_path, Path(file.filename or '').suffix.lstrip('.'))
        validate_dataframe_shape(df)
        return {
            "summaryData": summary,
            "rowCount": len(df),
            "columnCount": len(df.columns),
            "datasetId": datasetId,
        }
    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"Invalid summaryData JSON: {e.msg}")
    except ValueError as e:
        status = 413 if "exceeds the" in str(e) else 400
        raise HTTPException(status_code=status, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(temp_path)


def apply_filters(df: pd.DataFrame, filters: list) -> pd.DataFrame:
    filtered = df
    for flt in (filters or []):
        col = flt.get("column")
        op = str(flt.get("op", "eq")).lower()
        val = flt.get("value")
        if not col or col not in filtered.columns:
            continue
        series = filtered[col]
        try:
            if op == "eq":
                if pd.api.types.is_numeric_dtype(series):
                    filtered = filtered[series == float(val)]
                else:
                    filtered = filtered[series.astype(str).str.lower() == str(val).lower()]
            elif op == "neq":
                if pd.api.types.is_numeric_dtype(series):
                    filtered = filtered[series != float(val)]
                else:
                    filtered = filtered[series.astype(str).str.lower() != str(val).lower()]
            elif op == "gt":
                filtered = filtered[pd.to_numeric(series, errors="coerce") > float(val)]
            elif op == "gte":
                filtered = filtered[pd.to_numeric(series, errors="coerce") >= float(val)]
            elif op == "lt":
                filtered = filtered[pd.to_numeric(series, errors="coerce") < float(val)]
            elif op == "lte":
                filtered = filtered[pd.to_numeric(series, errors="coerce") <= float(val)]
            elif op == "contains":
                filtered = filtered[series.astype(str).str.contains(str(val), case=False, na=False, regex=False)]
            elif op == "in" and isinstance(val, list):
                lower_vals = {str(v).lower() for v in val}
                filtered = filtered[series.astype(str).str.lower().isin(lower_vals)]
            elif op == "not_null":
                filtered = filtered[series.notna()]
            elif op == "is_null":
                filtered = filtered[series.isna()]
        except Exception:
            continue
    return filtered


@app.post("/query")
async def query_dataset(
    file: UploadFile = File(...),
    querySpec: str = Form(...),
    format: str = Form(...),
    datasetId: str = Form(...),
    internal_token: Optional[str] = Header(default=None, alias="x-internal-service-token"),
):
    """
    Safe structured query engine for Python-Powered Chat and Custom Chart Builder.
    Executes exact Pandas filters, group-bys, aggregations, sorting, and chart extraction
    without arbitrary code execution.
    """
    verify_internal_service_token(internal_token)
    temp_path = await save_upload(file)
    try:
        spec = json.loads(querySpec)
        df = load_dataframe(temp_path, format)
        validate_dataframe_shape(df)

        total_rows = len(df)
        filtered = apply_filters(df, spec.get("filters", []))
        matched_rows = len(filtered)

        group_by = spec.get("groupBy")
        date_granularity = spec.get("dateGranularity")  # 'day' | 'month' | 'year'
        metrics = spec.get("metrics") or []
        chart_type = spec.get("chartType") or "bar"
        sort_by = spec.get("sortBy")
        sort_order = str(spec.get("sortOrder", "desc")).lower()
        limit = max(1, min(int(spec.get("limit", 25)), 100))

        # Scatter mode: raw x/y pairs
        if chart_type == "scatter":
            x_col = spec.get("xColumn") or group_by
            y_col = spec.get("yColumn") or (metrics[0].get("column") if metrics else None)
            if not x_col or not y_col or x_col not in filtered.columns or y_col not in filtered.columns:
                raise ValueError("Valid xColumn and yColumn are required for scatter chart")
            sub = filtered[[x_col, y_col]].apply(pd.to_numeric, errors="coerce").dropna().head(300)
            points = [{"x": safe_json_value(r[x_col]), "y": safe_json_value(r[y_col])} for _, r in sub.iterrows()]
            return {
                "totalRows": total_rows,
                "matchedRows": matched_rows,
                "rows": points[:50],
                "chart": {
                    "type": "scatter",
                    "title": spec.get("title") or f"{x_col} vs {y_col}",
                    "xKey": "x",
                    "yKey": "y",
                    "xLabel": x_col,
                    "yLabel": y_col,
                    "data": points,
                },
            }

        # Grouped aggregation
        if group_by and group_by in filtered.columns:
            work = filtered.copy()
            group_col = group_by
            if date_granularity in ("day", "month", "year"):
                dt = pd.to_datetime(work[group_by], errors="coerce")
                freq_map = {"day": "D", "month": "M", "year": "Y"}
                work["__period__"] = dt.dt.to_period(freq_map[date_granularity]).astype(str)
                work = work[dt.notna()]
                group_col = "__period__"

            if not metrics:
                grouped = work.groupby(group_col, dropna=False).size().reset_index(name="count")
                metric_keys = ["count"]
            else:
                agg_frames = []
                metric_keys = []
                for idx, m in enumerate(metrics[:4]):
                    m_col = m.get("column")
                    agg = str(m.get("agg", "count")).lower()
                    alias = m.get("alias") or (f"{agg}_{m_col}" if m_col else "count")
                    if agg == "count" and (not m_col or m_col not in work.columns):
                        s = work.groupby(group_col, dropna=False).size().rename(alias)
                    else:
                        if not m_col or m_col not in work.columns:
                            continue
                        if agg in ("sum", "mean", "median", "min", "max"):
                            work[f"__num_{idx}"] = pd.to_numeric(work[m_col], errors="coerce")
                            s = getattr(work.groupby(group_col, dropna=False)[f"__num_{idx}"], agg)().rename(alias)
                        elif agg == "nunique":
                            s = work.groupby(group_col, dropna=False)[m_col].nunique().rename(alias)
                        else:
                            s = work.groupby(group_col, dropna=False)[m_col].count().rename(alias)
                    agg_frames.append(s)
                    metric_keys.append(alias)
                if not agg_frames:
                    grouped = work.groupby(group_col, dropna=False).size().reset_index(name="count")
                    metric_keys = ["count"]
                else:
                    grouped = pd.concat(agg_frames, axis=1).reset_index()

            grouped = grouped.rename(columns={group_col: group_by})
            target_sort = sort_by if sort_by in grouped.columns else (group_by if date_granularity else metric_keys[0])
            ascending = sort_order == "asc" or (sort_by is None and bool(date_granularity))
            grouped = grouped.sort_values(by=target_sort, ascending=ascending).head(limit)

            rows_out = [
                {str(k): safe_json_value(v) for k, v in rec.items()}
                for rec in grouped.to_dict("records")
            ]

            y_key = metric_keys[0]
            return {
                "totalRows": total_rows,
                "matchedRows": matched_rows,
                "columns": list(grouped.columns),
                "rows": rows_out,
                "chart": {
                    "type": chart_type if chart_type in ("bar", "line", "pie") else "bar",
                    "title": spec.get("title") or f"{y_key} by {group_by}",
                    "xKey": group_by,
                    "yKey": y_key,
                    "data": rows_out,
                },
            }

        # Ungrouped scalar summary metrics
        summary_scalars: Dict[str, Any] = {"matchedRows": matched_rows, "totalRows": total_rows}
        for m in metrics[:6]:
            m_col = m.get("column")
            agg = str(m.get("agg", "count")).lower()
            alias = m.get("alias") or (f"{agg}_{m_col}" if m_col else "count")
            if agg == "count" and (not m_col or m_col not in filtered.columns):
                summary_scalars[alias] = matched_rows
            elif m_col and m_col in filtered.columns:
                if agg in ("sum", "mean", "median", "min", "max"):
                    num = pd.to_numeric(filtered[m_col], errors="coerce").dropna()
                    summary_scalars[alias] = safe_json_value(getattr(num, agg)()) if len(num) > 0 else None
                elif agg == "nunique":
                    summary_scalars[alias] = int(filtered[m_col].nunique())
                else:
                    summary_scalars[alias] = int(filtered[m_col].count())

        # Optional raw top/bottom rows
        select_cols = [c for c in (spec.get("columns") or []) if c in filtered.columns]
        view_df = filtered[select_cols] if select_cols else filtered
        if sort_by and sort_by in view_df.columns:
            view_df = view_df.sort_values(by=sort_by, ascending=(sort_order == "asc"))
        preview_rows = [
            {str(k): safe_json_value(v) for k, v in rec.items()}
            for rec in view_df.head(min(limit, 20)).replace({np.nan: None}).to_dict("records")
        ]

        return {
            "totalRows": total_rows,
            "matchedRows": matched_rows,
            "scalars": summary_scalars,
            "columns": list(view_df.columns),
            "rows": preview_rows,
            "chart": None,
        }

    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"Invalid querySpec JSON: {e.msg}")
    except ValueError as e:
        status = 413 if "exceeds the" in str(e) else 400
        raise HTTPException(status_code=status, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(temp_path)


@app.post("/compare")
async def compare_datasets(
    fileA: UploadFile = File(...),
    fileB: UploadFile = File(...),
    formatA: str = Form(...),
    formatB: str = Form(...),
    nameA: str = Form("Dataset A"),
    nameB: str = Form("Dataset B"),
    internal_token: Optional[str] = Header(default=None, alias="x-internal-service-token"),
):
    """Compare two datasets (period-over-period or before/after diff)."""
    verify_internal_service_token(internal_token)
    path_a = await save_upload(fileA)
    path_b = await save_upload(fileB)
    try:
        df_a = load_dataframe(path_a, formatA)
        df_b = load_dataframe(path_b, formatB)
        validate_dataframe_shape(df_a)
        validate_dataframe_shape(df_b)

        rows_a, cols_a = df_a.shape
        rows_b, cols_b = df_b.shape
        health_a = quick_health_score(df_a)
        health_b = quick_health_score(df_b)

        cols_set_a = set(df_a.columns)
        cols_set_b = set(df_b.columns)
        common_cols = [c for c in df_a.columns if c in cols_set_b]
        added_cols = [c for c in df_b.columns if c not in cols_set_a]
        removed_cols = [c for c in df_a.columns if c not in cols_set_b]

        def pct_change(a_val: float, b_val: float) -> Optional[float]:
            if a_val is None or b_val is None or a_val == 0:
                return None
            return round(((b_val - a_val) / abs(a_val)) * 100, 2)

        numeric_diffs = []
        category_shifts = []
        type_changes = []

        for col in common_cols:
            t_a = detect_column_type(df_a[col])
            t_b = detect_column_type(df_b[col])
            if t_a != t_b:
                type_changes.append({"column": str(col), "typeA": t_a, "typeB": t_b})

            null_pct_a = round(float(df_a[col].isnull().mean() * 100), 2)
            null_pct_b = round(float(df_b[col].isnull().mean() * 100), 2)

            if pd.api.types.is_numeric_dtype(df_a[col]) and pd.api.types.is_numeric_dtype(df_b[col]):
                s_a = df_a[col].dropna()
                s_b = df_b[col].dropna()
                mean_a = safe_json_value(s_a.mean()) if len(s_a) else None
                mean_b = safe_json_value(s_b.mean()) if len(s_b) else None
                sum_a = safe_json_value(s_a.sum()) if len(s_a) else None
                sum_b = safe_json_value(s_b.sum()) if len(s_b) else None
                median_a = safe_json_value(s_a.median()) if len(s_a) else None
                median_b = safe_json_value(s_b.median()) if len(s_b) else None
                numeric_diffs.append({
                    "column": str(col),
                    "meanA": mean_a,
                    "meanB": mean_b,
                    "meanPctChange": pct_change(mean_a, mean_b),
                    "sumA": sum_a,
                    "sumB": sum_b,
                    "sumPctChange": pct_change(sum_a, sum_b),
                    "medianA": median_a,
                    "medianB": median_b,
                    "missingPctA": null_pct_a,
                    "missingPctB": null_pct_b,
                })
            elif t_a == "categorical" or t_b == "categorical":
                vc_a = df_a[col].astype(str).value_counts().head(8)
                vc_b = df_b[col].astype(str).value_counts().head(8)
                top_keys = list(dict.fromkeys(list(vc_a.index) + list(vc_b.index)))[:8]
                items = []
                for k in top_keys:
                    ca = int(vc_a.get(k, 0))
                    cb = int(vc_b.get(k, 0))
                    items.append({
                        "category": str(k),
                        "countA": ca,
                        "countB": cb,
                        "delta": cb - ca,
                        "pctChange": pct_change(ca, cb),
                    })
                category_shifts.append({
                    "column": str(col),
                    "uniqueA": int(df_a[col].nunique()),
                    "uniqueB": int(df_b[col].nunique()),
                    "items": items,
                })

        return {
            "datasetA": {"name": nameA, "rows": rows_a, "columns": cols_a, "healthScore": health_a, "missingTotal": int(df_a.isnull().sum().sum()), "duplicates": int(df_a.duplicated().sum())},
            "datasetB": {"name": nameB, "rows": rows_b, "columns": cols_b, "healthScore": health_b, "missingTotal": int(df_b.isnull().sum().sum()), "duplicates": int(df_b.duplicated().sum())},
            "overview": {
                "rowsDiff": rows_b - rows_a,
                "rowsPctChange": pct_change(rows_a, rows_b),
                "colsDiff": cols_b - cols_a,
                "healthDiff": health_b - health_a,
            },
            "schema": {
                "commonColumns": [str(c) for c in common_cols],
                "addedColumns": [str(c) for c in added_cols],
                "removedColumns": [str(c) for c in removed_cols],
                "typeChanges": type_changes,
            },
            "numericDiffs": numeric_diffs,
            "categoryShifts": category_shifts[:5],
        }

    except ValueError as e:
        status = 413 if "exceeds the" in str(e) else 400
        raise HTTPException(status_code=status, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(path_a)
        os.unlink(path_b)


@app.post("/forecast")
async def forecast_dataset(
    file: UploadFile = File(...),
    format: str = Form(...),
    dateColumn: str = Form(...),
    valueColumn: str = Form(...),
    periods: int = Form(6),
    agg: str = Form("sum"),
    freq: str = Form("auto"),
    internal_token: Optional[str] = Header(default=None, alias="x-internal-service-token"),
):
    """1-Click Time-Series Forecasting with trend + seasonality and 95% confidence interval."""
    verify_internal_service_token(internal_token)
    temp_path = await save_upload(file)
    try:
        from sklearn.linear_model import Ridge

        df = load_dataframe(temp_path, format)
        validate_dataframe_shape(df)

        if dateColumn not in df.columns:
            raise ValueError(f"Date column '{dateColumn}' not found")
        if valueColumn not in df.columns:
            raise ValueError(f"Value column '{valueColumn}' not found")

        periods = max(1, min(int(periods), 24))
        work = df[[dateColumn, valueColumn]].copy()
        work["__dt__"] = pd.to_datetime(work[dateColumn], errors="coerce")
        work["__val__"] = pd.to_numeric(work[valueColumn], errors="coerce")
        work = work.dropna(subset=["__dt__", "__val__"]).sort_values("__dt__")

        if len(work) < 4:
            raise ValueError("At least 4 valid date/value records are required for forecasting")

        span_days = (work["__dt__"].max() - work["__dt__"].min()).days
        chosen_freq = freq.upper() if freq and freq.lower() != "auto" else (
            "M" if span_days >= 120 else ("W" if span_days >= 28 else "D")
        )
        if chosen_freq not in ("D", "W", "M"):
            chosen_freq = "M"

        work["__period__"] = work["__dt__"].dt.to_period(chosen_freq)
        agg_fn = agg if agg in ("sum", "mean", "median", "count") else "sum"
        grouped = getattr(work.groupby("__period__")["__val__"], agg_fn)().sort_index()

        # Reindex continuous periods if not huge
        if len(grouped) >= 3:
            full_idx = pd.period_range(grouped.index.min(), grouped.index.max(), freq=chosen_freq)
            if len(full_idx) <= 500:
                grouped = grouped.reindex(full_idx).interpolate(method="linear").bfill().ffill()

        if len(grouped) < 3:
            raise ValueError("At least 3 distinct time periods are required for forecasting")

        n = len(grouped)
        y = grouped.values.astype(float)
        t = np.arange(n, dtype=float)

        season_len = 12 if chosen_freq == "M" else (52 if chosen_freq == "W" else 7)
        use_season = n >= max(6, season_len // 2)

        def make_features(t_arr: np.ndarray) -> np.ndarray:
            cols = [t_arr]
            if use_season:
                cols.append(np.sin(2 * np.pi * t_arr / season_len))
                cols.append(np.cos(2 * np.pi * t_arr / season_len))
            return np.column_stack(cols)

        X_train = make_features(t)
        model = Ridge(alpha=1.0)
        model.fit(X_train, y)
        y_fit = model.predict(X_train)
        residuals = y - y_fit
        std_err = float(np.std(residuals, ddof=1)) if n > 2 else float(np.std(residuals))

        ss_res = float(np.sum(residuals ** 2))
        ss_tot = float(np.sum((y - np.mean(y)) ** 2))
        r2 = round(max(0.0, 1.0 - ss_res / ss_tot), 3) if ss_tot > 0 else 0.0

        t_future = np.arange(n, n + periods, dtype=float)
        X_future = make_features(t_future)
        y_pred = model.predict(X_future)

        # Keep non-negative if all historical data is non-negative
        all_non_neg = bool(np.all(y >= 0))

        last_period = grouped.index[-1]
        future_periods = pd.period_range(last_period + 1, periods=periods, freq=chosen_freq)

        series = []
        for p, actual_val in zip(grouped.index, y):
            series.append({
                "date": str(p),
                "actual": safe_json_value(actual_val),
                "predicted": None,
                "lower": None,
                "upper": None,
            })

        # Bridge point so chart line connects smoothly
        if series:
            series[-1]["predicted"] = series[-1]["actual"]

        forecast_values = []
        for idx, (p, pred_val) in enumerate(zip(future_periods, y_pred)):
            val = float(pred_val)
            # Confidence interval widens slightly with horizon
            margin = 1.96 * std_err * np.sqrt(1.0 + (idx + 1) / max(n, 1))
            low = val - margin
            high = val + margin
            if all_non_neg:
                val = max(0.0, val)
                low = max(0.0, low)
                high = max(0.0, high)
            forecast_values.append(val)
            series.append({
                "date": str(p),
                "actual": None,
                "predicted": safe_json_value(val),
                "lower": safe_json_value(low),
                "upper": safe_json_value(high),
            })

        avg_hist = float(np.mean(y))
        avg_fc = float(np.mean(forecast_values)) if forecast_values else avg_hist
        growth_pct = round(((avg_fc - avg_hist) / abs(avg_hist)) * 100, 2) if avg_hist != 0 else 0.0
        trend_dir = "up" if growth_pct > 2 else ("down" if growth_pct < -2 else "stable")

        return {
            "dateColumn": dateColumn,
            "valueColumn": valueColumn,
            "frequency": {"D": "Daily", "W": "Weekly", "M": "Monthly"}[chosen_freq],
            "aggregation": agg_fn,
            "periods": periods,
            "historicalCount": n,
            "metrics": {
                "trendDirection": trend_dir,
                "growthPct": growth_pct,
                "r2Score": r2,
                "avgHistorical": safe_json_value(avg_hist),
                "avgForecast": safe_json_value(avg_fc),
                "projectedTotal": safe_json_value(sum(forecast_values)),
            },
            "series": series,
        }

    except ValueError as e:
        status = 413 if "exceeds the" in str(e) else 400
        raise HTTPException(status_code=status, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        os.unlink(temp_path)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)