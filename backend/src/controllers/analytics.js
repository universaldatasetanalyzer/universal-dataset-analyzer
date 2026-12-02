const crypto = require('crypto');
const { query } = require('../db');
const { queryDataset, compareDatasets, forecastDataset } = require('../services/analysis');
const { generateComparisonSummary } = require('../services/ai');
const { materialize, deleteTemporaryFile } = require('../services/storage');

async function getDatasetWithAccess(datasetId, userId) {
  const result = await query(
    `SELECT d.* FROM datasets d
     WHERE d.id = $1
       AND (
         d.user_id = $2
         OR EXISTS (
           SELECT 1 FROM org_members om
           JOIN organizations o ON o.id = om.org_id
           WHERE om.user_id = $2 AND om.status = 'active' AND o.owner_id = d.user_id
         )
       )`,
    [datasetId, userId]
  );
  return result.rows[0] || null;
}

// ── Custom Chart Builder ─────────────────────────────────────────────────────

async function getCustomCharts(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    const existing = await query(
      `SELECT result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'custom_charts' ORDER BY created_at DESC LIMIT 1`,
      [ds.id]
    );
    res.json({ charts: existing.rows[0]?.result_data?.charts || [] });
  } catch (err) { next(err); }
}

async function buildCustomChart(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    const {
      chartType = 'bar',
      xColumn,
      yColumn,
      agg = 'sum',
      dateGranularity = null,
      filterColumn,
      filterOp = 'eq',
      filterValue,
      limit = 20,
      title,
      save = false,
    } = req.body;

    if (!xColumn) return res.status(400).json({ error: 'xColumn is required' });

    const filters = [];
    if (filterColumn && filterValue !== undefined && String(filterValue).trim() !== '') {
      filters.push({ column: filterColumn, op: filterOp, value: filterValue });
    }

    const querySpec = chartType === 'scatter'
      ? {
          chartType: 'scatter',
          xColumn,
          yColumn,
          filters,
          title: title || `${xColumn} vs ${yColumn}`,
        }
      : {
          chartType,
          groupBy: xColumn,
          dateGranularity: dateGranularity || null,
          metrics: yColumn && agg !== 'count'
            ? [{ column: yColumn, agg, alias: `${agg}_${yColumn}` }]
            : [{ column: yColumn || null, agg: 'count', alias: 'count' }],
          filters,
          limit: Math.max(1, Math.min(Number(limit) || 20, 50)),
          title: title || (yColumn && agg !== 'count' ? `${agg.toUpperCase()}(${yColumn}) by ${xColumn}` : `Count by ${xColumn}`),
        };

    const source = await materialize(ds.storage_key, ds.file_path);
    let result;
    try {
      result = await queryDataset(ds.id, source.path, querySpec, { format: ds.format || 'csv', requestId: req.id });
    } finally {
      if (source.temporary) await deleteTemporaryFile(source.path);
    }

    const chart = {
      id: crypto.randomUUID(),
      ...result.chart,
      config: { chartType, xColumn, yColumn, agg, dateGranularity, filterColumn, filterOp, filterValue, limit },
      matchedRows: result.matchedRows,
      totalRows: result.totalRows,
      createdAt: new Date().toISOString(),
    };

    if (save) {
      const existing = await query(
        `SELECT id, result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'custom_charts' ORDER BY created_at DESC LIMIT 1`,
        [ds.id]
      );
      const currentCharts = existing.rows[0]?.result_data?.charts || [];
      const updatedCharts = [chart, ...currentCharts].slice(0, 20);
      if (existing.rows.length > 0) {
        await query(
          `UPDATE analysis_results SET result_data = $1 WHERE id = $2`,
          [JSON.stringify({ charts: updatedCharts }), existing.rows[0].id]
        );
      } else {
        await query(
          `INSERT INTO analysis_results (dataset_id, result_type, result_data) VALUES ($1, 'custom_charts', $2)`,
          [ds.id, JSON.stringify({ charts: updatedCharts })]
        );
      }
    }

    res.json({ chart, rows: result.rows, matchedRows: result.matchedRows, totalRows: result.totalRows });
  } catch (err) { next(err); }
}

async function deleteCustomChart(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    const existing = await query(
      `SELECT id, result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'custom_charts' ORDER BY created_at DESC LIMIT 1`,
      [ds.id]
    );
    if (existing.rows.length === 0) return res.json({ charts: [] });

    const updatedCharts = (existing.rows[0].result_data?.charts || []).filter(c => c.id !== req.params.chartId);
    await query(
      `UPDATE analysis_results SET result_data = $1 WHERE id = $2`,
      [JSON.stringify({ charts: updatedCharts }), existing.rows[0].id]
    );
    res.json({ charts: updatedCharts });
  } catch (err) { next(err); }
}

// ── Period-over-Period / Two-Dataset Comparison ──────────────────────────────

async function compareDatasetsHandler(req, res, next) {
  try {
    const { datasetAId, datasetBId, language = 'en' } = req.body;
    if (!datasetAId || !datasetBId) {
      return res.status(400).json({ error: 'Both datasetAId and datasetBId are required' });
    }
    if (datasetAId === datasetBId) {
      return res.status(400).json({ error: 'Please select two different datasets to compare' });
    }

    const [dsA, dsB] = await Promise.all([
      getDatasetWithAccess(datasetAId, req.user.id),
      getDatasetWithAccess(datasetBId, req.user.id),
    ]);
    if (!dsA || !dsB) return res.status(404).json({ error: 'One or both datasets were not found' });

    const [sourceA, sourceB] = await Promise.all([
      materialize(dsA.storage_key, dsA.file_path),
      materialize(dsB.storage_key, dsB.file_path),
    ]);

    let comparison;
    try {
      comparison = await compareDatasets(
        sourceA.path, dsA.format || 'csv', dsA.name,
        sourceB.path, dsB.format || 'csv', dsB.name,
        { requestId: req.id }
      );
    } finally {
      if (sourceA.temporary) await deleteTemporaryFile(sourceA.path);
      if (sourceB.temporary) await deleteTemporaryFile(sourceB.path);
    }

    const aiSummary = await generateComparisonSummary(comparison, language === 'ar' ? 'ar' : 'en');
    res.json({ ...comparison, aiSummary });
  } catch (err) { next(err); }
}

// ── 1-Click Time-Series Forecasting ──────────────────────────────────────────

async function forecastDatasetHandler(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    const { dateColumn, valueColumn, periods = 6, agg = 'sum', freq = 'auto' } = req.body;
    if (!dateColumn || !valueColumn) {
      return res.status(400).json({ error: 'dateColumn and valueColumn are required' });
    }

    const source = await materialize(ds.storage_key, ds.file_path);
    try {
      const result = await forecastDataset(
        source.path,
        ds.format || 'csv',
        { dateColumn, valueColumn, periods, agg, freq },
        { requestId: req.id }
      );
      res.json(result);
    } finally {
      if (source.temporary) await deleteTemporaryFile(source.path);
    }
  } catch (err) { next(err); }
}

module.exports = {
  getCustomCharts,
  buildCustomChart,
  deleteCustomChart,
  compareDatasetsHandler,
  forecastDatasetHandler,
};
