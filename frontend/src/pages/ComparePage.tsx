import React, { useState, useEffect } from 'react';
import { GitCompare, RefreshCw, Sparkles, ArrowUpRight, ArrowDownRight, Minus, AlertCircle, Database } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts';
import ReactMarkdown from 'react-markdown';
import { Card, Badge } from '../components/ui';
import { analyticsApi, datasetsApi, type Dataset, type ComparisonResult } from '../services/api';
import { useStore } from '../store';

export const ComparePage: React.FC = () => {
  const { language } = useStore();
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [datasetA, setDatasetA] = useState('');
  const [datasetB, setDatasetB] = useState('');
  const [loadingList, setLoadingList] = useState(true);
  const [comparing, setComparing] = useState(false);
  const [result, setResult] = useState<ComparisonResult | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    datasetsApi.list()
      .then(res => {
        const own = res.datasets.filter(d => d.status === 'ready');
        const shared = ((res as unknown as { sharedDatasets?: Dataset[] }).sharedDatasets || []).filter(d => d.status === 'ready');
        const all = [...own, ...shared];
        setDatasets(all);
        if (all.length >= 2) {
          setDatasetA(all[1].id);
          setDatasetB(all[0].id);
        }
      })
      .catch(() => {})
      .finally(() => setLoadingList(false));
  }, []);

  async function runCompare() {
    if (!datasetA || !datasetB || datasetA === datasetB) return;
    setComparing(true);
    setError('');
    try {
      const res = await analyticsApi.compare(datasetA, datasetB, language);
      setResult(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Comparison failed');
    } finally {
      setComparing(false);
    }
  }

  const DeltaBadge = ({ pct }: { pct: number | null }) => {
    if (pct === null || pct === undefined) return <Badge variant="gray">—</Badge>;
    if (pct > 0) return <Badge variant="green"><span className="inline-flex items-center gap-0.5"><ArrowUpRight className="w-3 h-3" />+{pct}%</span></Badge>;
    if (pct < 0) return <Badge variant="red"><span className="inline-flex items-center gap-0.5"><ArrowDownRight className="w-3 h-3" />{pct}%</span></Badge>;
    return <Badge variant="gray"><span className="inline-flex items-center gap-0.5"><Minus className="w-3 h-3" />0%</span></Badge>;
  };

  const chartData = (result?.numericDiffs || []).slice(0, 8).map(n => ({
    name: n.column,
    [result?.datasetA.name || 'Dataset A']: n.meanA ?? 0,
    [result?.datasetB.name || 'Dataset B']: n.meanB ?? 0,
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-display font-bold flex items-center gap-2">
          <GitCompare className="w-6 h-6 text-brand-500" />
          {language === 'ar' ? 'مقارنة ملفين (Period-over-Period)' : 'Compare Datasets'}
        </h1>
        <p className="text-surface-500 text-sm mt-1">
          {language === 'ar'
            ? 'قارن بين فترتين أو نسختين لاكتشاف النمو، التراجع، وتغييرات الأعمدة تلقائيًا.'
            : 'Compare two datasets or periods to instantly uncover growth, drops, schema changes, and shifts.'}
        </p>
      </div>

      <Card className="p-5">
        {loadingList ? (
          <div className="h-12 bg-surface-100 dark:bg-surface-800 rounded-xl animate-pulse" />
        ) : datasets.length < 2 ? (
          <div className="flex flex-col items-center justify-center py-8 text-center">
            <Database className="w-10 h-10 text-surface-300 mb-2" />
            <p className="text-sm font-medium">{language === 'ar' ? 'تحتاج إلى ملفي بيانات جاهزين على الأقل للمقارنة' : 'You need at least 2 ready datasets to compare'}</p>
            <p className="text-xs text-surface-400 mt-1">{language === 'ar' ? 'ارفع ملفًا آخر من صفحة رفع البيانات ثم عد هنا.' : 'Upload a second dataset from Upload Dataset, then come back here.'}</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-5">
              <label className="text-xs font-medium text-surface-500 block mb-1">{language === 'ar' ? 'الملف الأساسي (قبل / الفترة A)' : 'Baseline Dataset (Period A)'}</label>
              <select value={datasetA} onChange={e => setDatasetA(e.target.value)} className="input w-full text-sm py-2">
                {datasets.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            <div className="sm:col-span-5">
              <label className="text-xs font-medium text-surface-500 block mb-1">{language === 'ar' ? 'ملف المقارنة (بعد / الفترة B)' : 'Comparison Dataset (Period B)'}</label>
              <select value={datasetB} onChange={e => setDatasetB(e.target.value)} className="input w-full text-sm py-2">
                {datasets.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            <div className="sm:col-span-2">
              <button
                onClick={runCompare}
                disabled={comparing || !datasetA || !datasetB || datasetA === datasetB}
                className="btn-primary w-full text-sm py-2 flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {comparing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <GitCompare className="w-4 h-4" />}
                {language === 'ar' ? 'قارن الآن' : 'Compare'}
              </button>
            </div>
          </div>
        )}
      </Card>

      {error && (
        <div className="flex items-center gap-2 p-3 rounded-xl bg-red-50 dark:bg-red-950/20 text-red-600 dark:text-red-400 text-sm">
          <AlertCircle className="w-4 h-4" /> {error}
        </div>
      )}

      {result && (
        <div className="space-y-6">
          {/* AI Summary */}
          {result.aiSummary && (
            <Card className="p-5 border border-brand-200 dark:border-brand-800 bg-brand-50/30 dark:bg-brand-950/20">
              <div className="flex items-center gap-2 mb-2">
                <Sparkles className="w-4 h-4 text-brand-500" />
                <h2 className="font-semibold text-sm">{language === 'ar' ? 'الملخص التنفيذي للمقارنة' : 'AI Executive Diff Summary'}</h2>
              </div>
              <div className="prose prose-sm dark:prose-invert max-w-none text-surface-700 dark:text-surface-300">
                <ReactMarkdown>{result.aiSummary}</ReactMarkdown>
              </div>
            </Card>
          )}

          {/* Overview KPI cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Card className="p-5">
              <p className="text-xs text-surface-400">{language === 'ar' ? 'الصفوف' : 'Rows'}</p>
              <div className="flex items-center justify-between mt-2">
                <p className="text-lg font-bold font-display">
                  {result.datasetA.rows.toLocaleString()} → {result.datasetB.rows.toLocaleString()}
                </p>
                <DeltaBadge pct={result.overview.rowsPctChange} />
              </div>
            </Card>
            <Card className="p-5">
              <p className="text-xs text-surface-400">{language === 'ar' ? 'الأعمدة' : 'Columns'}</p>
              <div className="flex items-center justify-between mt-2">
                <p className="text-lg font-bold font-display">
                  {result.datasetA.columns} → {result.datasetB.columns}
                </p>
                <Badge variant={result.overview.colsDiff === 0 ? 'gray' : 'blue'}>
                  {result.overview.colsDiff >= 0 ? `+${result.overview.colsDiff}` : result.overview.colsDiff}
                </Badge>
              </div>
            </Card>
            <Card className="p-5">
              <p className="text-xs text-surface-400">{language === 'ar' ? 'درجة الصحة' : 'Health Score'}</p>
              <div className="flex items-center justify-between mt-2">
                <p className="text-lg font-bold font-display">
                  {result.datasetA.healthScore}% → {result.datasetB.healthScore}%
                </p>
                <Badge variant={result.overview.healthDiff >= 0 ? 'green' : 'red'}>
                  {result.overview.healthDiff >= 0 ? `+${result.overview.healthDiff}` : result.overview.healthDiff} pts
                </Badge>
              </div>
            </Card>
          </div>

          {/* Schema Diff */}
          <Card className="p-5 space-y-3">
            <h2 className="font-semibold text-sm">{language === 'ar' ? 'تغييرات الهيكل (Schema Diff)' : 'Schema Diff'}</h2>
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge variant="gray">{result.schema.commonColumns.length} common</Badge>
              {result.schema.addedColumns.map(c => <Badge key={`add-${c}`} variant="green">+ Added: {c}</Badge>)}
              {result.schema.removedColumns.map(c => <Badge key={`rem-${c}`} variant="red">- Removed: {c}</Badge>)}
              {result.schema.typeChanges.map(tc => <Badge key={`tc-${tc.column}`} variant="yellow">{tc.column}: {tc.typeA} → {tc.typeB}</Badge>)}
            </div>
          </Card>

          {/* Numeric Comparison Table & Chart */}
          {result.numericDiffs.length > 0 && (
            <>
              <Card className="p-5">
                <h2 className="font-semibold text-sm mb-4">{language === 'ar' ? 'مقارنة متوسط الأعمدة الرقمية' : 'Numeric Column Means Comparison'}</h2>
                <ResponsiveContainer width="100%" height={240}>
                  <BarChart data={chartData} margin={{ top: 4, right: 8, left: -12, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-surface-200 dark:stroke-surface-800" />
                    <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <Tooltip />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey={result.datasetA.name} fill="#6366f1" radius={[4, 4, 0, 0]} />
                    <Bar dataKey={result.datasetB.name} fill="#10b981" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </Card>

              <Card className="overflow-hidden">
                <div className="p-4 border-b border-surface-100 dark:border-surface-800">
                  <h2 className="font-semibold text-sm">{language === 'ar' ? 'تفاصيل التغيّر في الأعمدة الرقمية' : 'Detailed Numeric Changes'}</h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-surface-50 dark:bg-surface-800/50 border-b border-surface-100 dark:border-surface-800">
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Column</th>
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Mean A</th>
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Mean B</th>
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Mean Δ</th>
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Sum A</th>
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Sum B</th>
                        <th className="py-2.5 px-4 text-left font-medium text-surface-500">Sum Δ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.numericDiffs.map(n => (
                        <tr key={n.column} className="border-t border-surface-100 dark:border-surface-800">
                          <td className="py-2.5 px-4 font-semibold">{n.column}</td>
                          <td className="py-2.5 px-4 font-mono">{n.meanA?.toLocaleString() ?? '—'}</td>
                          <td className="py-2.5 px-4 font-mono">{n.meanB?.toLocaleString() ?? '—'}</td>
                          <td className="py-2.5 px-4"><DeltaBadge pct={n.meanPctChange} /></td>
                          <td className="py-2.5 px-4 font-mono">{n.sumA?.toLocaleString() ?? '—'}</td>
                          <td className="py-2.5 px-4 font-mono">{n.sumB?.toLocaleString() ?? '—'}</td>
                          <td className="py-2.5 px-4"><DeltaBadge pct={n.sumPctChange} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            </>
          )}
        </div>
      )}
    </div>
  );
};
