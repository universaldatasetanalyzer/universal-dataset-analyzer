import React, { useRef } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  ScatterChart, Scatter, Cell, LineChart, Line, PieChart, Pie, Legend,
} from 'recharts';
import { Download } from 'lucide-react';
import type { InlineChartSpec } from '../../services/api';

const COLORS = ['#0ea5e9', '#6366f1', '#10b981', '#f59e0b', '#d946ef', '#ec4899', '#14b8a6', '#f97316', '#8b5cf6', '#06b6d4'];

interface DynamicChartProps {
  chart: InlineChartSpec;
  height?: number;
  allowDownload?: boolean;
}

export const DynamicChart: React.FC<DynamicChartProps> = ({ chart, height = 240, allowDownload = true }) => {
  const containerRef = useRef<HTMLDivElement>(null);

  const downloadPng = () => {
    const svg = containerRef.current?.querySelector('svg');
    if (!svg) return;
    const serializer = new XMLSerializer();
    const svgString = serializer.serializeToString(svg);
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = (svg.clientWidth || 640) * 2;
      canvas.height = (svg.clientHeight || 320) * 2;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(2, 2);
        ctx.drawImage(img, 0, 0);
        const link = document.createElement('a');
        link.download = `${(chart.title || 'chart').replace(/[^a-z0-9_-]/gi, '_')}.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
      }
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  if (!chart?.data || chart.data.length === 0) return null;

  return (
    <div ref={containerRef} className="w-full">
      <div className="flex items-center justify-between mb-2 gap-2">
        <p className="text-xs font-semibold text-surface-700 dark:text-surface-200 truncate">{chart.title}</p>
        {allowDownload && (
          <button
            type="button"
            onClick={downloadPng}
            title="Download PNG"
            className="text-surface-400 hover:text-brand-500 transition-colors p-1 rounded-md hover:bg-surface-100 dark:hover:bg-surface-800"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {chart.type === 'bar' && (
        <ResponsiveContainer width="100%" height={height}>
          <BarChart data={chart.data} margin={{ top: 4, right: 8, left: -12, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" className="stroke-surface-200 dark:stroke-surface-800" />
            <XAxis
              dataKey={chart.xKey}
              tick={{ fontSize: 10 }}
              tickFormatter={v => String(v ?? '').length > 12 ? String(v).slice(0, 12) + '…' : String(v ?? '')}
            />
            <YAxis tick={{ fontSize: 10 }} />
            <Tooltip />
            <Bar dataKey={chart.yKey} radius={[4, 4, 0, 0]}>
              {chart.data.map((_, i) => (
                <Cell key={i} fill={COLORS[i % COLORS.length]} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      )}

      {chart.type === 'line' && (
        <ResponsiveContainer width="100%" height={height}>
          <LineChart data={chart.data} margin={{ top: 4, right: 8, left: -12, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" className="stroke-surface-200 dark:stroke-surface-800" />
            <XAxis dataKey={chart.xKey} tick={{ fontSize: 10 }} />
            <YAxis tick={{ fontSize: 10 }} />
            <Tooltip />
            <Line type="monotone" dataKey={chart.yKey} stroke="#0ea5e9" strokeWidth={2.5} dot={{ r: 3 }} />
          </LineChart>
        </ResponsiveContainer>
      )}

      {chart.type === 'pie' && (
        <ResponsiveContainer width="100%" height={height}>
          <PieChart>
            <Pie
              data={chart.data}
              dataKey={chart.yKey}
              nameKey={chart.xKey}
              cx="50%"
              cy="50%"
              innerRadius={40}
              outerRadius={74}
              paddingAngle={2}
              strokeWidth={0}
            >
              {chart.data.map((_, i) => (
                <Cell key={i} fill={COLORS[i % COLORS.length]} />
              ))}
            </Pie>
            <Tooltip />
            <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 11 }} />
          </PieChart>
        </ResponsiveContainer>
      )}

      {chart.type === 'scatter' && (
        <ResponsiveContainer width="100%" height={height}>
          <ScatterChart margin={{ top: 4, right: 8, left: -12, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" className="stroke-surface-200 dark:stroke-surface-800" />
            <XAxis dataKey="x" name={chart.xLabel || 'X'} type="number" tick={{ fontSize: 10 }} />
            <YAxis dataKey="y" name={chart.yLabel || 'Y'} type="number" tick={{ fontSize: 10 }} />
            <Tooltip cursor={{ strokeDasharray: '3 3' }} />
            <Scatter data={chart.data} fill="#6366f1" opacity={0.75} />
          </ScatterChart>
        </ResponsiveContainer>
      )}
    </div>
  );
};
