import React, { useState, useCallback, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Upload, X, CheckCircle2, AlertCircle, Clock, Database, ArrowRight, Trash2, Lock, Sparkles, Link2, RefreshCw } from 'lucide-react';
import { Card, Badge, Progress } from '../components/ui';
import { datasetsApi, formatBytes, formatDate, type Dataset } from '../services/api';
import { useStore } from '../store';
import { useNavigate } from 'react-router-dom';

interface UploadFile {
  id: string;
  file: File;
  progress: number;
  status: 'uploading' | 'success' | 'error';
  error?: string;
  datasetId?: string;
}

const ACCEPTED = ['.csv', '.xlsx', '.xls', '.tsv', '.json'];

export const UploadPage: React.FC = () => {
  const [dragging, setDragging] = useState(false);
  const [files, setFiles] = useState<UploadFile[]>([]);
  const { datasets, setDatasets, setSelectedDataset, authUser, language } = useStore();
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [importUrl, setImportUrl] = useState('');
  const [importName, setImportName] = useState('');
  const [importingUrl, setImportingUrl] = useState(false);
  const [importError, setImportError] = useState('');
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const navigate = useNavigate();
  const isPro = authUser?.plan === 'pro';

  const refreshHistory = useCallback(async () => {
    try {
      const res = await datasetsApi.list();
      setDatasets(res.datasets);
    } catch {
      // Keep the current view if the refresh fails; the next poll can recover.
    } finally {
      setLoadingHistory(false);
    }
  }, [setDatasets]);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  useEffect(() => {
    if (!datasets.some(ds => ds.status === 'processing')) return;

    const interval = window.setInterval(refreshHistory, 4000);
    return () => window.clearInterval(interval);
  }, [datasets, refreshHistory]);

  const startUpload = useCallback((rawFiles: File[]) => {
    const newFiles: UploadFile[] = rawFiles.map(f => ({
      id: Math.random().toString(36).slice(2),
      file: f,
      progress: 0,
      status: 'uploading',
    }));
    setFiles(prev => [...newFiles, ...prev]);

    newFiles.forEach(uf => {
      datasetsApi.upload(uf.file, (pct) => {
        setFiles(prev => prev.map(f => f.id === uf.id ? { ...f, progress: pct } : f));
      }).then((res: { dataset: Dataset }) => {
        setFiles(prev => prev.map(f => f.id === uf.id
          ? { ...f, progress: 100, status: 'success', datasetId: res.dataset.id } : f));
        setSelectedDataset(res.dataset);
        refreshHistory();
      }).catch((err: Error) => {
        setFiles(prev => prev.map(f => f.id === uf.id
          ? { ...f, progress: 100, status: 'error', error: err.message } : f));
      });
    });
  }, [refreshHistory, setSelectedDataset]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length) startUpload(dropped);
  }, [startUpload]);

  const handleInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) startUpload(Array.from(e.target.files));
  };

  const handleImportUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importUrl.trim() || !isPro) return;
    setImportingUrl(true);
    setImportError('');
    try {
      const res = await datasetsApi.importUrl(importUrl.trim(), importName.trim() || undefined);
      setSelectedDataset(res.dataset);
      setImportUrl('');
      setImportName('');
      await refreshHistory();
    } catch (err: unknown) {
      setImportError(err instanceof Error ? err.message : 'Failed to import from URL');
    } finally {
      setImportingUrl(false);
    }
  };

  const handleSyncDataset = async (id: string) => {
    setSyncingId(id);
    try {
      const res = await datasetsApi.sync(id);
      if (useStore.getState().selectedDataset?.id === id) setSelectedDataset(res.dataset);
      await refreshHistory();
    } catch (err) {
      console.error('Sync failed:', err);
    } finally {
      setSyncingId(null);
    }
  };

  const removeFile = (id: string) => setFiles(prev => prev.filter(f => f.id !== id));

  const deleteDataset = async (id: string) => {
    const dataset = datasets.find(ds => ds.id === id);
    if (!dataset || !window.confirm(`Delete ${dataset.name}? This removes the uploaded file, analysis results, and cleaned copy.`)) return;
    try {
      await datasetsApi.delete(id);
      setDatasets(datasets.filter(ds => ds.id !== id));
      if (useStore.getState().selectedDataset?.id === id) setSelectedDataset(null);
      await refreshHistory();
    } catch (err) {
      console.error('Delete failed:', err);
    }
  };

  const fileIcon = (status: string) => {
    if (status === 'success') return <CheckCircle2 className="w-5 h-5 text-emerald-500" />;
    if (status === 'error') return <AlertCircle className="w-5 h-5 text-red-500" />;
    return <Clock className="w-5 h-5 text-brand-500 animate-pulse" />;
  };

  return (
    <div className="max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-display font-bold">Upload Dataset</h1>
        <p className="text-surface-500 text-sm mt-1">Upload CSV, Excel, JSON, or TSV files for analysis.</p>
      </div>

      <div
        onDragOver={e => { if (!isPro) return; e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={isPro ? handleDrop : (e) => e.preventDefault()}
        className={`relative border-2 border-dashed rounded-2xl p-12 text-center transition-all duration-300 group
          ${!isPro
            ? 'border-surface-200 dark:border-surface-800 bg-surface-50 dark:bg-surface-800/30 cursor-default'
            : dragging
              ? 'border-brand-500 bg-brand-50 dark:bg-brand-950/20 scale-[1.01] cursor-pointer'
              : 'border-surface-300 dark:border-surface-700 hover:border-brand-400 dark:hover:border-brand-600 hover:bg-surface-50 dark:hover:bg-surface-800/30 cursor-pointer'
          }`}
      >
        {isPro && (
          <input type="file" multiple accept={ACCEPTED.join(',')} onChange={handleInput}
            className="absolute inset-0 opacity-0 cursor-pointer" />
        )}
        {isPro ? (
          <motion.div animate={{ scale: dragging ? 1.1 : 1 }} transition={{ duration: 0.2 }}>
            <div className={`w-16 h-16 rounded-2xl mx-auto flex items-center justify-center mb-4 transition-colors ${dragging ? 'bg-brand-100 dark:bg-brand-900' : 'bg-surface-100 dark:bg-surface-800 group-hover:bg-brand-50 dark:group-hover:bg-brand-950/30'}`}>
              <Upload className={`w-7 h-7 transition-colors ${dragging ? 'text-brand-600' : 'text-surface-400 group-hover:text-brand-500'}`} />
            </div>
            <h3 className="text-base font-semibold mb-1">{dragging ? 'Drop your files here' : 'Drag & drop your files'}</h3>
            <p className="text-sm text-surface-500 mb-4">or <span className="text-brand-500 font-medium">browse from your computer</span></p>
            <div className="flex items-center justify-center gap-2 flex-wrap">
              {ACCEPTED.map(ext => (
                <span key={ext} className="px-2.5 py-1 bg-surface-100 dark:bg-surface-800 rounded-lg text-xs font-mono text-surface-500">{ext}</span>
              ))}
            </div>
            <p className="text-xs text-surface-400 mt-3">Max file size: 500 MB</p>
          </motion.div>
        ) : (
          <div>
            <div className="w-16 h-16 rounded-2xl mx-auto flex items-center justify-center mb-4 bg-surface-100 dark:bg-surface-800">
              <Lock className="w-7 h-7 text-surface-400" />
            </div>
            <h3 className="text-base font-semibold mb-1">Uploading your own data needs Pro</h3>
            <p className="text-sm text-surface-500 mb-5 max-w-sm mx-auto">
              Your free plan comes with a demo dataset you can fully explore below — clean it, chat with it,
              see every analysis. Upgrade to upload CSV, Excel, JSON, or TSV files of your own.
            </p>
            <button
              onClick={() => navigate('/billing')}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white text-sm font-semibold transition-colors"
            >
              <Sparkles className="w-4 h-4" />
              Upgrade to Pro
            </button>
          </div>
        )}
      </div>

      {isPro && (
        <Card className="p-5">
          <div className="flex items-center gap-2 mb-3">
            <Link2 className="w-4 h-4 text-brand-500" />
            <h3 className="text-sm font-semibold">Import from Google Sheets / URL</h3>
          </div>
          <p className="text-xs text-surface-400 mb-3">
            {language === 'ar'
              ? 'الصق رابط Google Sheet عام (أي شخص لديه الرابط) أو رابط ملف CSV/JSON/Excel مباشر للمزامنة التلقائية في أي وقت.'
              : 'Paste a public Google Sheet link ("Anyone with the link → Viewer") or direct CSV/JSON/Excel URL — sync & re-analyze with 1 click anytime.'}
          </p>
          <form onSubmit={handleImportUrl} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
            <input
              type="url"
              required
              value={importUrl}
              onChange={e => setImportUrl(e.target.value)}
              placeholder="https://docs.google.com/spreadsheets/d/... or https://.../data.csv"
              className="input sm:col-span-7 text-xs py-2"
            />
            <input
              type="text"
              value={importName}
              onChange={e => setImportName(e.target.value)}
              placeholder={language === 'ar' ? 'اسم الملف (اختياري)' : 'Dataset name (optional)'}
              className="input sm:col-span-3 text-xs py-2"
            />
            <button
              type="submit"
              disabled={importingUrl || !importUrl.trim()}
              className="btn-primary sm:col-span-2 text-xs py-2 flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              {importingUrl ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
              {language === 'ar' ? 'استيراد' : 'Import'}
            </button>
          </form>
          {importError && <p className="text-xs text-red-500 mt-2">{importError}</p>}
        </Card>
      )}

      <AnimatePresence>
        {files.length > 0 && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            <Card className="overflow-hidden">
              <div className="p-4 border-b border-surface-200 dark:border-surface-800 flex items-center justify-between">
                <h3 className="font-semibold text-sm">Upload Queue ({files.length})</h3>
                <span className="text-xs text-surface-400">{files.filter(f => f.status === 'success').length}/{files.length} complete</span>
              </div>
              <div className="divide-y divide-surface-100 dark:divide-surface-800">
                {files.map(f => (
                  <motion.div key={f.id} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }}
                    className="flex items-center gap-4 p-4">
                    {fileIcon(f.status)}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{f.file.name}</p>
                      <div className="flex items-center gap-3 mt-1.5">
                        <Progress value={f.progress} className="flex-1"
                          color={f.status === 'error' ? 'bg-red-500' : f.status === 'success' ? 'bg-emerald-500' : 'bg-brand-500'} />
                        <span className="text-xs text-surface-400 flex-shrink-0">
                          {f.status === 'uploading' ? `${Math.round(f.progress)}%` : formatBytes(f.file.size)}
                        </span>
                      </div>
                      {f.status === 'error' && <p className="text-xs text-red-500 mt-1">{f.error}</p>}
                      {f.status === 'success' && f.datasetId && (
                        <button
                          onClick={() => {
                            const uploadedDataset = useStore.getState().datasets.find(ds => ds.id === f.datasetId);
                            if (uploadedDataset) setSelectedDataset(uploadedDataset);
                            navigate('/summary');
                          }}
                          className="text-xs text-brand-500 mt-1 flex items-center gap-1 hover:text-brand-600"
                        >
                          View analysis <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    <button onClick={() => removeFile(f.id)} className="text-surface-400 hover:text-surface-600 transition-colors ml-2">
                      <X className="w-4 h-4" />
                    </button>
                  </motion.div>
                ))}
              </div>
            </Card>
          </motion.div>
        )}
      </AnimatePresence>

      <div>
        <h2 className="font-display font-semibold text-base mb-4">Upload History</h2>
        <Card className="overflow-hidden">
          {loadingHistory ? (
            <div className="p-6 space-y-3">
              {[1,2,3].map(i => <div key={i} className="h-14 bg-surface-100 dark:bg-surface-800 rounded-xl animate-pulse" />)}
            </div>
          ) : datasets.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Database className="w-10 h-10 text-surface-300 mb-3" />
              <p className="text-surface-500 text-sm">No datasets uploaded yet</p>
            </div>
          ) : (
            <div className="divide-y divide-surface-100 dark:divide-surface-800">
              {datasets.map((ds: Dataset) => (
                <div key={ds.id} className="flex items-center gap-4 p-4 hover:bg-surface-50 dark:hover:bg-surface-800/50 transition-colors group">
                  <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-brand-50 to-brand-100 dark:from-brand-950 dark:to-brand-900 flex items-center justify-center flex-shrink-0">
                    <Database className="w-5 h-5 text-brand-500" />
                  </div>
                  <div className="flex-1 min-w-0 cursor-pointer" onClick={() => { setSelectedDataset(ds); navigate('/summary'); }}>
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium truncate">{ds.name}</p>
                      {ds.isDemo && <Badge variant="purple">Demo</Badge>}
                      {ds.sourceUrl && <Badge variant="blue">Live URL</Badge>}
                    </div>
                    <p className="text-xs text-surface-400">{formatBytes(ds.size)} · {(ds.rows || 0).toLocaleString()} rows · {formatDate(ds.uploadedAt)}</p>
                  </div>
                  <Badge variant={ds.status === 'ready' ? 'green' : ds.status === 'processing' ? 'yellow' : 'red'}>
                    {ds.status}
                  </Badge>
                  {ds.sourceUrl && (
                    <button
                      onClick={() => handleSyncDataset(ds.id)}
                      disabled={syncingId === ds.id}
                      title="Sync & Re-analyze from live URL"
                      className="text-xs px-2.5 py-1 rounded-lg border border-brand-200 dark:border-brand-800 text-brand-500 hover:bg-brand-50 dark:hover:bg-brand-950/30 flex items-center gap-1 disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${syncingId === ds.id ? 'animate-spin' : ''}`} />
                      Sync
                    </button>
                  )}
                  <button onClick={() => deleteDataset(ds.id)}
                    className="text-surface-300 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100 ml-1">
                    <Trash2 className="w-4 h-4" />
                  </button>
                  <ArrowRight className="w-4 h-4 text-surface-400 opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                    onClick={() => { setSelectedDataset(ds); navigate('/summary'); }} />
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
};
