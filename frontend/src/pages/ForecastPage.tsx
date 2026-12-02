import React, { useState, useEffect } from 'react';
import { TrendingUp, TrendingDown, Minus, RefreshCw, Database, AlertCircle, Sparkles } from 'lucide-react';
import {
  ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from 'recharts';
import { Card, Badge } from '../components/ui';
import { analyticsApi, datasetsApi, type Column, type ForecastResult } from '../services/api';
import { useStore } from '../store';

export const ForecastPage: React.FC = () => {
  const { selectedDataset, language } = useStore();
  const [columns, setColumns] = useState<Column[]>([]);
  const [dateColumn, setDateColumn] = useState('');
  const [valueColumn, setValueColumn] = useState('');
  const [periods, setPeriods] = useState(6);
  const [agg, setAgg] = useState<'sum' | 'mean' | 'median' | 'count'>('sum');
  const [freq, setFreq] = useState<'auto' | 'M' | 'W' | 'D'>('auto');
  const [loadingCols, setLoadingCols] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ForecastResult | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!selectedDataset) return;
    setLoadingCols(true);
    setResult(null);
    setError('');
    datasetsApi.getSummary(selectedDataset.id)
      .then(s => {
        const cols = s?.columns || [];
        setColumns(cols);
        const dateGuess = cols.find(c => c.type === 'datetime')
          || cols.find(c => /date|time|month|year|day|created|order/i.test(c.name))
          || cols[0];
        const numGuess = cols.find(c => c.type === 'numeric' && !/id$/i.test(c.name))
          || cols.find(c => c.type === 'numeric');
        if (dateGuess) setDateColumn(dateGuess.name);
        if (numGuess) setValueColumn(numGuess.name);
      })
      .catch(() => {})
      .finally(() => setLoadingCols(false));
  }, [selectedDataset?.id]);

  async function runForecast() {
    if (!selectedDataset || !dateColumn || !valueColumn) return;
    setRunning(true);
    setError('');
    try {
      const res = await analyticsApi.forecast(selectedDataset.id, {
        dateColumn,
        valueColumn,
        periods,
        agg,
        freq,
      });
      setResult(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Forecast failed');
    } finally {
      setRunning(false);
    }
  }

  if (!selectedDataset) return (
    <div className="flex flex-col items-center justify-center h-64 text-center">
      <Database className="w-12 h-12 text-surface-300 mb-3" />
      <h2 className="font-semibold mb-1">No dataset selected</h2>
      <p className="text-sm text-surface-500 mt-1">Go to <a href="/upload" className="text-brand-500 hover:underline">My Datasets</a> and select a dataset first.</p>
    </div>
  );

  const numericCols = columns.filter(c => c.type === 'numeric');

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-display font-bold flex items-center gap-2">
          <TrendingUp className="w-6 h-6 text-brand-500" />
          {language === 'ar' ? 'التنبؤ المستقبلي (1-Click Forecasting)' : 'Time-Series Forecasting'}
        </h1>
        <p className="text-surface-500 text-sm mt-1">
          {selectedDataset.name} — {language === 'ar' ? 'توقع القيم المستقبلية مع نطاق الثقة 95% بضغطة زر' : 'Project upcoming periods with trend, seasonality & 95% confidence band'}
        </p>
      </div>

      <Card className="p-5">
        {loadingCols ? (
          <div className="h-12 bg-surface-100 dark:bg-surface-800 rounded-xl animate-pulse" />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
            <div>
              <label className="text-xs text-surface-500 block mb-1">{language === 'ar' ? 'عمود التاريخ' : 'Date Column'}</label>
              <select value={dateColumn} onChange={e => setDateColumn(e.target.value)} className="input w-full text-xs py-2">
                {columns.map(c => <option key={c.name} value={c.name}>{c.name} ({c.type})</option>)}
              </select>
            </div>
            <div>
              <label className="text-xs text-surface-500 block mb-1">{language === 'ar' ? 'العمود المستهدف' : 'Target Metric'}</label>
              <select value={valueColumn} onChange={e => setValueColumn(e.target.value)} className="input w-full text-xs py-2">
                {numericCols.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="text-xs text-surface-500 block mb-1">{language === 'ar' ? 'عدد الفترات القادمة' : 'Forecast Horizon'}</label>
              <select value={periods} onChange={e => setPeriods(Number(e.target.value))} className="input w-full text-xs py-2">
                <option value={3}>3 periods</option>
                <option value={6}>6 periods</option>
                <option value={12}>12 periods</option>
                <option value={18}>18 periods</option>
              </select>
            </div>
            <div>
              <label className="text-xs text-surface-500 block mb-1">{language === 'ar' ? 'التجميع' : 'Aggregation'}</label>
              <select value={agg} onChange={e => setAgg(e.target.value as 'sum' | 'mean' | 'median' | 'count')} className="input w-full text-xs py-2">
                <option value="sum">Sum</option>
                <option value="mean">Average</option>
                <option value="median">Median</option>
                <option value="count">Count</option>
              </select>
            </div>
            <div>
              <label className="text-xs text-surface-500 block mb-1">{language === 'ar' ? 'التكرار الزمني' : 'Frequency'}</label>
              <select value={freq} onChange={e => setFreq(e.target.value as 'auto' | 'M' | 'W' | 'D')} className="input w-full text-xs py-2">
                <option value="auto">Auto-detect</option>
                <option value="M">Monthly</option>
                <option value="W">Weekly</option>
                <option value="D">Daily</option>
              </select>
            </div>
            <div>
              <button
                onClick={runForecast}
                disabled={running || !dateColumn || !valueColumn}
                className="btn-primary w-full text-xs py-2 flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {running ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                {language === 'ar' ? 'تنبؤ الآن' : 'Run Forecast'}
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
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Card className="p-4">
              <p className="text-xs text-surface-400">{language === 'ar' ? 'الاتجاه المتوقع' : 'Projected Trend'}</p>
              <div className="flex items-center gap-2 mt-1.5">
                {result.metrics.trendDirection === 'up' && <TrendingUp className="w-5 h-5 text-emerald-500" />}
                {result.metrics.trendDirection === 'down' && <TrendingDown className="w-5 h-5 text-red-500" />}
                {result.metrics.trendDirection === 'stable' && <Minus className="w-5 h-5 text-amber-500" />}
                <span className="text-xl font-bold font-display">
                  {result.metrics.growthPct > 0 ? `+${result.metrics.growthPct}%` : `${result.metrics.growthPct}%`}
                </span>
              </div>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-surface-400">{language === 'ar' ? `الإجمالي المتوقع (${result.periods} فترات)` : `Projected Total (${result.periods} periods)`}</p>
              <p className="text-xl font-bold font-display mt-1.5">{result.metrics.projectedTotal?.toLocaleString()}</p>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-surface-400">{language === 'ar' ? 'المتوسط التاريخي ← المتوقع' : 'Historical → Forecast Avg'}</p>
              <p className="text-sm font-bold font-display mt-2">
                {result.metrics.avgHistorical?.toLocaleString()} → {result.metrics.avgForecast?.toLocaleString()}
              </p>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-surface-400">{language === 'ar' ? 'دقة الملاءمة (R²)' : 'Model Fit (R²)'}</p>
              <div className="flex items-center gap-2 mt-1.5">
                <p className="text-xl font-bold font-display">{Math.round(result.metrics.r2Score * 100)}%</p>
                <Badge variant={result.metrics.r2Score >= 0.6 ? 'green' : 'yellow'}>{result.frequency}</Badge>
              </div>
            </Card>
          </div>

          <Card className="p-5">
            <h2 className="font-semibold text-sm mb-1">
              {result.valueColumn} ({result.aggregation}) — {result.frequency} Forecast
            </h2>
            <p className="text-xs text-surface-400 mb-4">
              Solid blue = historical actuals · Dashed purple = predicted forecast · Shaded area = 95% confidence band
            </p>
            <ResponsiveContainer width="100%" height={320}>
              <ComposedChart data={result.series} margin={{ top: 8, right: 16, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-surface-200 dark:stroke-surface-800" />
                <XAxis dataKey="date" tick={{ fontSize: 10 }} />
                <YAxis tick={{ fontSize: 10 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Area type="monotone" dataKey="upper" name="Upper 95%" stroke="none" fill="#8b5cf6" fillOpacity={0.15} />
                <Area type="monotone" dataKey="lower" name="Lower 95%" stroke="none" fill="#8b5cf6" fillOpacity={0.05} />
                <Line type="monotone" dataKey="actual" name="Actual" stroke="#0ea5e9" strokeWidth={2.5} dot={{ r: 3 }} connectNulls />
                <Line type="monotone" dataKey="predicted" name="Forecast" stroke="#8b5cf6" strokeWidth={2.5} strokeDasharray="6 4" dot={{ r: 3 }} connectNulls />
              </ComposedChart>
            </ResponsiveContainer>
          </Card>
        </div>
      )}
    </div>
  );
};
