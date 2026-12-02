import React, { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { FileText, Plus, Trash2, Download, RefreshCw, Clock, Share2, Printer, Check, Link2, Upload as UploadIcon } from 'lucide-react';
import { Card, Badge } from '../components/ui';
import { reportsApi, datasetsApi, formatDate, type Report, type Dataset } from '../services/api';
import { useStore } from '../store';

export const ReportsPage: React.FC = () => {
  const { language } = useStore();
  const [reports, setReports]     = useState<Report[]>([]);
  const [datasets, setDatasets]   = useState<Dataset[]>([]);
  const [loading, setLoading]     = useState(true);
  const [generating, setGenerating] = useState(false);
  const [showForm, setShowForm]   = useState(false);
  const [datasetId, setDatasetId] = useState('');
  const [reportLang, setReportLang] = useState<'en' | 'ar'>(language);
  const [brandName, setBrandName] = useState('');
  const [brandLogo, setBrandLogo] = useState('');
  const [copiedId, setCopiedId]   = useState<string | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([reportsApi.list(), datasetsApi.list()]).then(([r, d]) => {
      setReports(r.reports);
      const own    = d.datasets.filter(ds => ds.status === 'ready');
      const shared = ((d as unknown as { sharedDatasets: Dataset[] }).sharedDatasets || []).filter(ds => ds.status === 'ready');
      setDatasets([...own, ...shared]);
      setLoading(false);
    });
    const poll = setInterval(async () => {
      try {
        const r = await reportsApi.list();
        setReports(r.reports);
      } catch { /* ignore transient poll errors */ }
    }, 5000);
    return () => clearInterval(poll);
  }, []);

  function handleLogoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 250 * 1024) {
      alert('Logo image must be under 250 KB');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setBrandLogo(reader.result);
    };
    reader.readAsDataURL(file);
  }

  async function generate() {
    if (!datasetId) return;
    setGenerating(true);
    try {
      const res = await reportsApi.generate(datasetId, 'full', undefined, {
        language: reportLang,
        brandName: brandName.trim() || undefined,
        brandLogo: brandLogo || undefined,
      });
      setReports(prev => [res.report, ...prev]);
      setShowForm(false);
      setDatasetId('');
    } catch (err) { console.error(err); }
    finally { setGenerating(false); }
  }

  async function toggleShare(report: Report) {
    setSharingId(report.id);
    try {
      const res = await reportsApi.toggleShare(report.id);
      setReports(prev => prev.map(r => r.id === report.id ? { ...r, isPublic: res.isPublic, shareToken: res.shareToken } : r));
      if (res.isPublic && res.shareToken) {
        const url = reportsApi.getPublicUrl(res.shareToken);
        await navigator.clipboard?.writeText(url).catch(() => {});
        setCopiedId(report.id);
        setTimeout(() => setCopiedId(null), 3000);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setSharingId(null);
    }
  }

  async function copyShareLink(report: Report) {
    if (!report.shareToken) return;
    const url = reportsApi.getPublicUrl(report.shareToken);
    await navigator.clipboard?.writeText(url).catch(() => {});
    setCopiedId(report.id);
    setTimeout(() => setCopiedId(null), 2500);
  }

  async function deleteReport(id: string) {
    try {
      await reportsApi.delete(id);
      setReports(prev => prev.filter(r => r.id !== id));
    } catch (err) { console.error(err); }
  }

  const statusBadge = (s: string) => {
    if (s === 'ready')      return <Badge variant="green">Ready</Badge>;
    if (s === 'generating') return <Badge variant="yellow">Generating…</Badge>;
    if (s === 'error')      return <Badge variant="red">Error</Badge>;
    return <Badge variant="gray">{s}</Badge>;
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-display font-bold">Reports</h1>
          <p className="text-surface-500 text-sm mt-1">Generate white-label HTML/PDF reports and share read-only links</p>
        </div>
        <button onClick={() => setShowForm(!showForm)} className="btn-primary flex items-center gap-2 text-sm px-4 py-2.5">
          <Plus className="w-4 h-4" /> Generate Report
        </button>
      </div>

      {showForm && (
        <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }}>
          <Card className="p-6 space-y-4">
            <h2 className="font-semibold text-sm">New Branded Report</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div>
                <label className="text-xs font-medium text-surface-500 mb-1 block">Dataset</label>
                <select
                  value={datasetId}
                  onChange={e => setDatasetId(e.target.value)}
                  className="input w-full text-sm py-2"
                >
                  <option value="">Select dataset…</option>
                  {datasets.map(d => (
                    <option key={d.id} value={d.id}>
                      {d.source === 'shared' ? `📤 ${d.name} (shared by ${d.sharedByName})` : d.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-surface-500 mb-1 block">Report Language</label>
                <select
                  value={reportLang}
                  onChange={e => setReportLang(e.target.value as 'en' | 'ar')}
                  className="input w-full text-sm py-2"
                >
                  <option value="en">English (LTR)</option>
                  <option value="ar">العربية (RTL)</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-surface-500 mb-1 block">Company / Brand Name (White-Label)</label>
                <input
                  value={brandName}
                  onChange={e => setBrandName(e.target.value)}
                  placeholder="e.g. Acme Analytics"
                  className="input w-full text-sm py-2"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-surface-500 mb-1 block">Brand Logo (optional)</label>
                <label className="flex items-center justify-center gap-2 text-xs px-3 py-2 rounded-xl border border-dashed border-surface-300 dark:border-surface-700 cursor-pointer hover:border-brand-500">
                  <UploadIcon className="w-3.5 h-3.5 text-surface-400" />
                  <span className="truncate">{brandLogo ? 'Logo uploaded ✓' : 'Upload PNG/SVG (<250KB)'}</span>
                  <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" onChange={handleLogoUpload} className="hidden" />
                </label>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                onClick={() => { setShowForm(false); setDatasetId(''); }}
                className="text-sm px-4 py-2 rounded-xl border border-surface-200 dark:border-surface-700 hover:bg-surface-50 dark:hover:bg-surface-800"
              >
                Cancel
              </button>
              <button
                onClick={generate}
                disabled={!datasetId || generating}
                className="btn-primary text-sm px-4 py-2 disabled:opacity-50 flex items-center gap-2"
              >
                {generating ? <RefreshCw className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
                Generate
              </button>
            </div>
          </Card>
        </motion.div>
      )}

      <Card className="overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1,2,3].map(i => <div key={i} className="h-14 bg-surface-100 dark:bg-surface-800 rounded-xl animate-pulse" />)}
          </div>
        ) : reports.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <FileText className="w-10 h-10 text-surface-300 mb-3" />
            <p className="text-surface-500 text-sm">No reports generated yet</p>
            <button onClick={() => setShowForm(true)} className="btn-primary mt-4 text-sm px-4 py-2">Generate your first report</button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-surface-100 dark:border-surface-800 bg-surface-50/50 dark:bg-surface-800/30">
                  {['Name', 'Dataset', 'Status', 'Size', 'Created', 'Actions'].map(h => (
                    <th key={h} className="text-left py-3 px-4 font-medium text-surface-500 text-xs">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {reports.map(r => (
                  <tr key={r.id} className="border-b border-surface-100 dark:border-surface-800/50 hover:bg-surface-50 dark:hover:bg-surface-800/30 transition-colors">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2">
                        <FileText className="w-4 h-4 text-brand-500 flex-shrink-0" />
                        <span className="font-medium text-xs">{r.name}</span>
                        {r.language === 'ar' && <Badge variant="purple">AR RTL</Badge>}
                        {r.isPublic && <Badge variant="blue">Public</Badge>}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-xs text-surface-500">{r.datasetName || '—'}</td>
                    <td className="py-3 px-4">{statusBadge(r.status)}</td>
                    <td className="py-3 px-4 text-xs text-surface-400">{r.size || '—'}</td>
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-1.5 text-xs text-surface-400">
                        <Clock className="w-3 h-3" />{formatDate(r.createdAt)}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2">
                        {r.status === 'ready' && (
                          <>
                            <button
                              onClick={() => reportsApi.openForPrint(r.id)}
                              title="Print / Save as PDF"
                              className="text-surface-500 hover:text-brand-500 transition-colors p-1"
                            >
                              <Printer className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => toggleShare(r)}
                              disabled={sharingId === r.id}
                              title={r.isPublic ? 'Disable public link' : 'Share public read-only link'}
                              className={`transition-colors p-1 ${r.isPublic ? 'text-emerald-500 hover:text-emerald-600' : 'text-surface-500 hover:text-brand-500'}`}
                            >
                              <Share2 className="w-4 h-4" />
                            </button>
                            {r.isPublic && r.shareToken && (
                              <button
                                onClick={() => copyShareLink(r)}
                                title="Copy public share link"
                                className="text-xs px-2 py-0.5 rounded-lg bg-brand-50 dark:bg-brand-950/40 text-brand-600 dark:text-brand-400 flex items-center gap-1 hover:bg-brand-100"
                              >
                                {copiedId === r.id ? <Check className="w-3 h-3" /> : <Link2 className="w-3 h-3" />}
                                {copiedId === r.id ? 'Copied!' : 'Copy Link'}
                              </button>
                            )}
                            <button
                              onClick={() => reportsApi.download(r.id)}
                              title="Download HTML"
                              className="text-brand-500 hover:text-brand-600 transition-colors p-1"
                            >
                              <Download className="w-4 h-4" />
                            </button>
                          </>
                        )}
                        <button onClick={() => deleteReport(r.id)} title="Delete" className="text-surface-400 hover:text-red-500 transition-colors p-1">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
};
