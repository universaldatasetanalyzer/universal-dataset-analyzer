const { GoogleGenerativeAI } = require('@google/generative-ai');

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL   = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'];

function getClient() {
  if (!API_KEY || API_KEY === 'your-gemini-api-key') return null;
  return new GoogleGenerativeAI(API_KEY);
}

const MODEL_TIMEOUT_MS = 15000;

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function callWithFallback(createOperation) {
  const modelsToTry = [MODEL, ...FALLBACK_MODELS.filter(m => m !== MODEL)];
  let lastErr;
  for (const modelName of modelsToTry) {
    try {
      return await withTimeout(
        createOperation(modelName),
        MODEL_TIMEOUT_MS,
        `Gemini model ${modelName}`
      );
    } catch (err) {
      lastErr = err;
      console.warn(`Gemini model ${modelName} failed (${err.message}). Trying fallback if available...`);
    }
  }
  throw lastErr;
}

function isArabicText(text) {
  return /[\u0600-\u06FF]/.test(String(text || ''));
}

function buildGeminiHistory(previousMessages) {
  // Gemini startChat requires alternating user/model turns starting with user
  // and ending with model (since sendMessage appends a user turn).
  const normalized = [];
  for (const m of previousMessages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const text = String(m.content || '').trim();
    if (!text) continue;
    if (normalized.length === 0 && role !== 'user') continue;
    if (normalized.length > 0 && normalized[normalized.length - 1].role === role) {
      normalized[normalized.length - 1].parts[0].text += `\n\n${text}`;
    } else {
      normalized.push({ role, parts: [{ text }] });
    }
  }
  // If history ends with a user turn (e.g. an earlier failed request), drop the
  // trailing unpaired user turn from history so we don't send two user turns in a row.
  while (normalized.length > 0 && normalized[normalized.length - 1].role === 'user') {
    normalized.pop();
  }
  return normalized;
}

// ── Plan Safe Structured Query for Python-Powered Chat ────────────────────────
async function planDatasetQuery(userMessage, datasetContext) {
  const client = getClient();
  if (!client || !datasetContext?.columnSummary?.length) return { needsQuery: false };

  const schemaDesc = datasetContext.columnSummary
    .map(c => `${c.name} (${c.type})`)
    .join(', ');

  const prompt = `You are a query planner for a tabular dataset.
Available columns (use EXACT column names only): ${schemaDesc}
User question: "${userMessage}"

Decide if answering accurately requires running an exact filter, aggregation, group-by, top-N ranking, or chart on the full dataset (for example: totals by category, averages by region, filtered counts, monthly trends, or explicit chart requests).
If the question is only asking for general column names, basic summary stats already known, or non-computational explanations, return {"needsQuery": false}.

Otherwise return ONLY valid JSON:
{
  "needsQuery": true,
  "querySpec": {
    "title": "Short descriptive chart/table title",
    "filters": [{"column": "exact_col", "op": "eq|neq|gt|gte|lt|lte|contains|not_null", "value": "..."}],
    "groupBy": "exact_col_or_null",
    "dateGranularity": "day|month|year|null",
    "metrics": [{"column": "exact_col_or_null", "agg": "sum|mean|median|min|max|count|nunique", "alias": "short_label"}],
    "chartType": "bar|line|pie|scatter|table",
    "sortBy": "alias_or_col_or_null",
    "sortOrder": "desc|asc",
    "limit": 15
  }
}`;

  try {
    const text = await callWithFallback(async (modelName) => {
      const model = client.getGenerativeModel({
        model: modelName,
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
      });
      const res = await model.generateContent(prompt);
      return res.response.text();
    });
    const parsed = JSON.parse(text);
    if (parsed?.needsQuery && parsed?.querySpec) {
      return { needsQuery: true, querySpec: parsed.querySpec };
    }
    return { needsQuery: false };
  } catch (err) {
    console.warn('Query planner skipped:', err.message);
    return { needsQuery: false };
  }
}

// ── Chat with Dataset ─────────────────────────────────────────────────────────
async function chatWithDataset(messages, datasetContext, computedResult = null) {
  const client = getClient();
  const lastMsg = messages[messages.length - 1]?.content || '';
  if (!client) return getMockResponse(lastMsg);

  const respondInArabic = isArabicText(lastMsg);

  const columnDetails = (datasetContext.columnSummary || []).map(c => {
    if (respondInArabic) {
      let line = `- عمود "${c.name}" (نوعه: ${c.type}): يحتوي على ${c.uniqueCount ?? 'غير محدد'} قيمة فريدة، ونسبة النواقص ${c.nullPercent ? c.nullPercent.toFixed(1) : 0}%`;
      if (c.min !== undefined && c.max !== undefined) {
        line += ` | الحد الأدنى (Min): ${c.min} | الحد الأقصى (Max): ${c.max} | المتوسط (Mean): ${c.mean !== undefined ? Number(c.mean).toFixed(2) : 'N/A'}`;
      }
      if (c.sample && c.sample.length > 0) {
        line += ` | عينة من القيم: [${c.sample.slice(0, 5).join(', ')}]`;
      }
      return line;
    }

    let line = `- Column "${c.name}" (type: ${c.type}): ${c.uniqueCount ?? 'unknown'} unique values, ${c.nullPercent ? c.nullPercent.toFixed(1) : 0}% missing`;
    if (c.min !== undefined && c.max !== undefined) {
      line += ` | Min: ${c.min} | Max: ${c.max} | Mean: ${c.mean !== undefined ? Number(c.mean).toFixed(2) : 'N/A'}`;
    }
    if (c.sample && c.sample.length > 0) {
      line += ` | Sample values: [${c.sample.slice(0, 5).join(', ')}]`;
    }
    return line;
  }).join('\n');

  const computedBlockAr = computedResult
    ? `\n=== نتائج الحساب الدقيق على كامل ملف البيانات (استخدم هذه الأرقام بدقة 100%) ===\n${JSON.stringify({
        totalRows: computedResult.totalRows,
        matchedRows: computedResult.matchedRows,
        scalars: computedResult.scalars,
        rows: (computedResult.rows || []).slice(0, 15),
      }, null, 2)}\n`
    : '';

  const computedBlockEn = computedResult
    ? `\n=== Exact Computed Results on Full Dataset (MUST use these exact figures) ===\n${JSON.stringify({
        totalRows: computedResult.totalRows,
        matchedRows: computedResult.matchedRows,
        scalars: computedResult.scalars,
        rows: (computedResult.rows || []).slice(0, 15),
      }, null, 2)}\n`
    : '';

  const systemPrompt = respondInArabic
    ? `أنت مساعد ذكاء اصطناعي متخصص في تحليل البيانات ومربوط حصرياً بقاعدة البيانات التالية:

=== معلومات ملف البيانات ===
اسم الملف: ${datasetContext.name || 'Dataset'}
عدد الصفوف: ${datasetContext.rows?.toLocaleString() || 'غير معروف'}
عدد الأعمدة: ${datasetContext.columns || 'غير معروف'}
نوع الملف: ${datasetContext.format?.toUpperCase() || 'N/A'}
درجة جودة البيانات (Health Score): ${datasetContext.healthScore ?? 'N/A'}%

=== تفاصيل الأعمدة والإحصائيات ===
${columnDetails}
${computedBlockAr}
${datasetContext.sampleRows ? `=== عينة من بيانات الصفوف الأولى ===\n${datasetContext.sampleRows}\n` : ''}

=== التعليمات والقواعد الصارمة (إلزامية) ===
1. اللغة: أجب باللغة العربية الفصحى البسيطة فقط (مع إبقاء أسماء الأعمدة والأرقام كما هي).
2. ممنوع كتابة أكواد نهائياً: أجب بالأرقام والنتائج المستخرجة مباشرة، ولا تكتب أي كود (Python/Pandas/SQL) إلا إذا طلب المستخدم ذلك صراحة.
3. النطاق الحصري للداتا: أجب فقط عن الأسئلة المتعلقة بملف البيانات "${datasetContext.name || ''}". لأي موضوع خارج نطاق هذا الملف، اعتذر بأدب واذكر أنك مخصص فقط لتحليل هذا الملف.
4. ممنوع وضع قوالب فارغة (Placeholders): استخرج القيم الحقيقية من الإحصائيات أو نتائج الحساب الدقيق مباشرة دون تخمين.
5. التنسيق: استخدم تنسيق Markdown واضح (نقاط وعناوين عريضة).`
    : `You are an AI data analysis assistant exclusively connected to the following dataset:

=== Dataset Overview ===
Dataset Name: ${datasetContext.name || 'Dataset'}
Total Rows: ${datasetContext.rows?.toLocaleString() || 'Unknown'}
Total Columns: ${datasetContext.columns || 'Unknown'}
Format: ${datasetContext.format?.toUpperCase() || 'N/A'}
Health Score: ${datasetContext.healthScore ?? 'N/A'}%

=== Column Details & Statistics ===
${columnDetails}
${computedBlockEn}
${datasetContext.sampleRows ? `=== Sample Rows ===\n${datasetContext.sampleRows}\n` : ''}

=== Strict Rules (Mandatory) ===
1. Language: Respond ONLY in clear English (matching the user's English prompt).
2. No Code Unless Explicitly Requested: Answer directly with real numbers and findings extracted from the dataset. Do not write Python, Pandas, or SQL code unless the user explicitly asks for code.
3. Strict Dataset Scope: Only answer questions related to the dataset "${datasetContext.name || ''}". For unrelated general topics, politely decline and explain that you are dedicated strictly to analyzing this dataset.
4. No Placeholders: Never output placeholders like "[value]" or "[product name]". Report actual values from the provided statistics or exact computed results without guessing.
5. Formatting: Use clean Markdown (bullet points and bold headings) for readability.`;

  try {
    const genAI = client;
    const history = buildGeminiHistory(messages.slice(0, -1));

    return await callWithFallback(async (modelName) => {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction: systemPrompt,
      });
      const chat = model.startChat({ history });
      const result = await chat.sendMessage(lastMsg);
      return result.response.text();
    });
  } catch (err) {
    console.error('Gemini chat error:', err.message);
    throw new Error(`Gemini API error: ${err.message}`);
  }
}

// ── Generate AI Insights ──────────────────────────────────────────────────────
async function generateAIInsights(datasetContext) {
  const client = getClient();
  if (!client) return getMockInsights(datasetContext);

  const prompt = `You are an expert decision intelligence analyst. Analyze the dataset summary below and produce useful, evidence-based decisions for the dataset owner. First infer the dataset domain (sales, marketing, finance, operations, HR, healthcare, education, etc.) from the column names and values. Do not assume it is sales. Discover the strongest opportunities, risks, segments, time windows, thresholds, and next actions yourself.

${datasetContext.language === 'ar' ? 'Write every human-readable field in Modern Standard Arabic. Keep dataset names, column names, numbers, and technical identifiers unchanged.' : 'Write every human-readable field in English.'}

Rules for decisions:
- Every decision must be specific and actionable, not generic advice.
- Ground claims in the supplied statistics. Never invent exact facts that are not present.
- If a date/time, amount, price, budget, target, or threshold can be estimated, include a practical range and clearly label it as an estimate.
- For sales data, identify the best period/segment/product and suggest an offer, timing, and estimated discount or budget with reasoning. For other domains, make the equivalent decision (for example staffing, retention, inventory, campaign allocation, risk response, or process improvement).
- Return 3 to 6 decisions, ordered by expected impact. Include a quick validation step for each decision.

Dataset summary:

Dataset: ${datasetContext.name}
Rows: ${datasetContext.rows?.toLocaleString()}
Columns: ${datasetContext.columns}
Health Score: ${datasetContext.healthScore}%

Column details:
${JSON.stringify(datasetContext.columnSummary || [], null, 2)}

Quality issues:
${JSON.stringify(datasetContext.qualityIssues || [], null, 2)}

Return ONLY a valid JSON object with this exact structure, no markdown, no explanation:
{
  "executiveSummary": "2-3 paragraph executive summary",
  "keyFindings": [
    {"title": "...", "description": "...", "impact": "high|medium|low", "metric": "..."}
  ],
  "trends": [
    {"title": "...", "description": "...", "direction": "up|down|neutral"}
  ],
  "correlations": [
    {"col1": "...", "col2": "...", "strength": 0.0, "description": "..."}
  ],
  "anomalies": [
    {"title": "...", "description": "...", "severity": "info|warning|error"}
  ],
  "recommendations": ["..."],
  "decisionBrief": [
    {
      "title": "Short decision title",
      "decision": "The decision the owner should make",
      "action": "The concrete next action to take",
      "when": "Best time, period, segment, or trigger; use 'Not available in data' when unknown",
      "value": "Estimated amount, range, target, or priority; use 'Not estimable' when unsupported",
      "evidence": "Specific columns, statistic, comparison, or pattern supporting this",
      "impact": "high|medium|low",
      "confidence": 0.0,
      "validation": "A quick test or metric to validate the decision"
    }
  ]
}`;

  try {
    const genAI = client;
    const text = await callWithFallback(async (modelName) => {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.3,
        },
      });
      const result = await model.generateContent(prompt);
      return result.response.text();
    });
    return { ...JSON.parse(text), _language: datasetContext.language || 'en' };
  } catch (err) {
    console.error('Gemini insights error:', err.message);
    return getMockInsights(datasetContext);
  }
}

// ── Mock responses ────────────────────────────────────────────────────────────
function getMockResponse(question) {
  const q = question.toLowerCase();
  if (q.includes('missing') || q.includes('null')) {
    return `Based on the dataset analysis, here are the missing value patterns:\n\n**Recommendations:**\n- Use median imputation for numeric columns\n- Use mode imputation for categorical columns\n- Consider dropping rows with >50% missing values\n\nNavigate to the **Data Quality** page for precise numbers.`;
  }
  if (q.includes('summary') || q.includes('overview')) {
    return `Here's an overview of your dataset:\n\n- Visit the **Summary** page for detailed column breakdown\n- The **Quality** page shows health score and issues\n- The **Visualize** page shows charts for all numeric columns`;
  }
  return `I'm ready to analyze your dataset! I can help with:\n\n1. **Statistical questions** — distributions, averages, ranges\n2. **Quality questions** — missing values, outliers, duplicates\n3. **Trend analysis** — patterns over time or categories\n4. **Correlation analysis** — relationships between columns\n\n*Note: Configure GEMINI_API_KEY in the backend .env file for full AI capabilities.*`;
}

function getMockInsights(ctx) {
  if (ctx.language === 'ar') return {
    _language: 'ar',
    executiveSummary: `تحتوي مجموعة البيانات "${ctx.name}" على ${ctx.rows?.toLocaleString() || 0} سجلًا و${ctx.columns || 0} عمود، مع درجة صحة ${ctx.healthScore || 0}%. ${ctx.healthScore > 80 ? 'البيانات نظيفة ومنظمة بشكل عام.' : 'ينبغي معالجة بعض مشكلات الجودة قبل التحليل.'}`,
    keyFindings: [
      { title: 'نظرة عامة على البيانات', description: `${ctx.rows?.toLocaleString() || 0} سجل عبر ${ctx.columns || 0} متغير. درجة الصحة: ${ctx.healthScore || 0}%.`, impact: 'high', metric: `صحة ${ctx.healthScore || 0}%` },
      { title: 'جودة البيانات', description: 'راجع صفحة جودة البيانات لتحليل القيم المفقودة والقيم الشاذة بالتفصيل.', impact: 'medium', metric: 'راجع الجودة' },
    ],
    trends: [{ title: 'إعداد الذكاء الاصطناعي', description: 'أضف GEMINI_API_KEY إلى ملف البيئة في backend لتفعيل التحليل الذكي الكامل.', direction: 'up' }],
    correlations: [],
    anomalies: [{ title: 'الذكاء الاصطناعي غير مفعّل', description: 'أضف مفتاح Gemini إلى ملف البيئة في backend للحصول على رؤى حقيقية.', severity: 'info' }],
    recommendations: ['أضف مفتاح Gemini لتفعيل الرؤى الكاملة', 'راجع تقرير جودة البيانات', 'نظّف البيانات قبل التحليل'],
  };
  return {
    _language: 'en',
    executiveSummary: `The dataset "${ctx.name}" contains ${ctx.rows?.toLocaleString() || 0} rows and ${ctx.columns || 0} columns with a health score of ${ctx.healthScore || 0}%. ${ctx.healthScore > 80 ? 'The data is generally clean and well-structured.' : 'Some quality issues should be addressed before analysis.'}`,
    keyFindings: [
      { title: 'Dataset Overview', description: `${ctx.rows?.toLocaleString() || 0} records across ${ctx.columns || 0} variables. Health score: ${ctx.healthScore || 0}%.`, impact: 'high', metric: `${ctx.healthScore || 0}% health` },
      { title: 'Data Quality', description: 'Review the Quality page for detailed missing value analysis and outlier detection.', impact: 'medium', metric: 'Check quality' },
    ],
    trends: [
      { title: 'Configure AI', description: 'Set GEMINI_API_KEY in backend .env to enable real AI-powered analysis.', direction: 'up' },
    ],
    correlations: [],
    anomalies: [
      { title: 'AI Not Configured', description: 'Add your Gemini API key to the backend .env file for real AI insights.', severity: 'info' },
    ],
    recommendations: ['Configure Gemini API key for full AI insights', 'Review data quality report', 'Clean data before analysis'],
  };
}

async function generateComparisonSummary(comparison, language = 'en') {
  const client = getClient();
  if (!client) {
    return language === 'ar'
      ? `تمت مقارنة "${comparison.datasetA?.name}" مع "${comparison.datasetB?.name}": تغيّر عدد الصفوف بمقدار ${comparison.overview?.rowsDiff ?? 0} وتغيّرت درجة الصحة بمقدار ${comparison.overview?.healthDiff ?? 0} نقطة.`
      : `Compared "${comparison.datasetA?.name}" vs "${comparison.datasetB?.name}": rows changed by ${comparison.overview?.rowsDiff ?? 0} and health score changed by ${comparison.overview?.healthDiff ?? 0} points.`;
  }

  const prompt = `You are a concise executive data analyst. Summarize the key changes between Dataset A and Dataset B in 3-5 crisp bullet points with exact numbers and percentages.
${language === 'ar' ? 'Write in Modern Standard Arabic while keeping column names and numbers clear.' : 'Write in clear English.'}

Comparison Data:
${JSON.stringify({
  datasetA: comparison.datasetA,
  datasetB: comparison.datasetB,
  overview: comparison.overview,
  schema: comparison.schema,
  numericDiffs: (comparison.numericDiffs || []).slice(0, 8),
}, null, 2)}`;

  try {
    return await callWithFallback(async (modelName) => {
      const model = client.getGenerativeModel({ model: modelName });
      const res = await model.generateContent(prompt);
      return res.response.text();
    });
  } catch (err) {
    console.warn('Comparison AI summary failed:', err.message);
    return null;
  }
}

module.exports = { chatWithDataset, generateAIInsights, planDatasetQuery, generateComparisonSummary };