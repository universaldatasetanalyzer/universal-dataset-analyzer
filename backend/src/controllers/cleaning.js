const { query }         = require('../db');
const { cleanDataset, analyzeDataset }  = require('../services/analysis');
const { createNotification } = require('../services/notifications');
const { deleteObject, materialize, deleteTemporaryFile, readBuffer, putBuffer, createObjectKey } = require('../services/storage');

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

async function getMemberRole(datasetOwnerId, userId) {
  if (datasetOwnerId === userId) return 'owner';
  const result = await query(
    `SELECT om.role FROM org_members om
     JOIN organizations o ON o.id = om.org_id
     WHERE om.user_id = $1 AND om.status = 'active' AND o.owner_id = $2 LIMIT 1`,
    [userId, datasetOwnerId]
  );
  return result.rows[0]?.role || null;
}

async function previewClean(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    // viewer مش يقدر يعمل cleaning
    const role = await getMemberRole(ds.user_id, req.user.id);
    if (role === 'viewer') return res.status(403).json({ error: 'Viewers cannot perform cleaning operations' });

    const source = await materialize(ds.storage_key, ds.file_path);
    try {
      const result = await cleanDataset(ds.id, source.path, { ...req.body.operations, preview: true }, { requestId: req.id });
      res.json(result);
    } finally {
      if (source.temporary) await deleteTemporaryFile(source.path);
    }
  } catch (err) { next(err); }
}

async function applyClean(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    // viewer مش يقدر يعمل cleaning
    const role = await getMemberRole(ds.user_id, req.user.id);
    if (role === 'viewer') return res.status(403).json({ error: 'Viewers cannot perform cleaning operations' });

    const source = await materialize(ds.storage_key, ds.file_path);
    let result;
    try {
      result = await cleanDataset(ds.id, source.path, { ...req.body.operations, preview: false }, { requestId: req.id });
    } finally {
      if (source.temporary) await deleteTemporaryFile(source.path);
    }

    if (result.cleanedFilePath) {
      const previousResult = await query(
        `SELECT result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'cleaned' LIMIT 1`,
        [ds.id]
      );
      const resultData = JSON.stringify({
        filePath: result.cleanedFilePath,
        storageKey: result.cleanedStorageKey,
        operations: req.body.operations,
        appliedAt: new Date(),
      });

      const updated = await query(
        `UPDATE analysis_results
         SET result_data = $2
         WHERE dataset_id = $1 AND result_type = 'cleaned'
         RETURNING id`,
        [ds.id, resultData]
      );

      if (updated.rows.length === 0) {
        await query(
          `INSERT INTO analysis_results (dataset_id, result_type, result_data)
           VALUES ($1, 'cleaned', $2)`,
          [ds.id, resultData]
        );
      }
      const previousPath = previousResult.rows[0]?.result_data?.filePath;
      const previousStorageKey = previousResult.rows[0]?.result_data?.storageKey;
      if (previousPath && previousPath !== result.cleanedFilePath) await deleteObject(previousPath);
      if (previousStorageKey && previousStorageKey !== result.cleanedStorageKey) await deleteObject(previousStorageKey);
      await createNotification({
        userId: req.user.id,
        title: 'Cleaning complete',
        message: `${ds.name} has been cleaned and the updated file is ready to download.`,
        type: 'success',
        eventKey: `dataset:cleaned:${ds.id}:${Date.now()}`,
      });
    }

    res.json(result);
  } catch (err) { next(err); }
}

async function recommendClean(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    const [summaryRes, qualityRes] = await Promise.all([
      query(`SELECT result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'summary' ORDER BY created_at DESC LIMIT 1`, [ds.id]),
      query(`SELECT result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'quality' ORDER BY created_at DESC LIMIT 1`, [ds.id]),
    ]);

    const summary = summaryRes.rows[0]?.result_data || {};
    const quality = qualityRes.rows[0]?.result_data || {};
    const columns = summary.columns || [];
    const issues = quality.issues || [];

    const operations = {
      removeDuplicates: false,
      dropEmptyColumns: false,
      fillMissing: {},
      outliers: {},
      text: {},
    };
    const reasons = [];

    if ((quality.totalDuplicates || 0) > 0) {
      operations.removeDuplicates = true;
      reasons.push({
        en: `Remove ${quality.totalDuplicates} exact duplicate rows`,
        ar: `إزالة ${quality.totalDuplicates} صف مكرر تمامًا`,
      });
    }

    const emptyCols = columns.filter(c => (c.nullPercent || 0) >= 99.9);
    if (emptyCols.length > 0) {
      operations.dropEmptyColumns = true;
      reasons.push({
        en: `Drop ${emptyCols.length} completely empty column(s)`,
        ar: `حذف ${emptyCols.length} عمود فارغ بالكامل`,
      });
    }

    for (const col of columns) {
      if ((col.nullCount || 0) > 0 && (col.nullPercent || 0) < 99.9) {
        if (col.type === 'numeric') {
          operations.fillMissing[col.name] = 'median';
          reasons.push({
            en: `Fill ${col.nullCount} missing values in "${col.name}" with median`,
            ar: `ملء ${col.nullCount} قيمة مفقودة في "${col.name}" بالوسيط (Median)`,
          });
        } else {
          operations.fillMissing[col.name] = 'mode';
          reasons.push({
            en: `Fill ${col.nullCount} missing values in "${col.name}" with most frequent value (Mode)`,
            ar: `ملء ${col.nullCount} قيمة مفقودة في "${col.name}" بالقيمة الأكثر تكرارًا (Mode)`,
          });
        }
      }
    }

    const outlierIssues = issues.filter(i => i.type === 'outlier' && i.column);
    for (const oi of outlierIssues) {
      operations.outliers[oi.column] = 'cap';
      reasons.push({
        en: `Cap ${oi.count} outlier value(s) in "${oi.column}" using IQR bounds`,
        ar: `تقليم ${oi.count} قيمة شاذة في "${oi.column}" بحدود IQR`,
      });
    }

    const textCols = columns.filter(c => c.type === 'categorical' || c.type === 'text').slice(0, 3);
    for (const tc of textCols) {
      operations.text[tc.name] = ['trim'];
    }
    if (textCols.length > 0 && reasons.length === 0) {
      reasons.push({
        en: `Trim extra whitespace in ${textCols.map(c => c.name).join(', ')}`,
        ar: `تنظيف المسافات الزائدة في الأعمدة النصية`,
      });
    }

    res.json({ operations, reasons, currentHealthScore: quality.healthScore ?? ds.health_score ?? 0 });
  } catch (err) { next(err); }
}

async function promoteClean(req, res, next) {
  try {
    const ds = await getDatasetWithAccess(req.params.id, req.user.id);
    if (!ds) return res.status(404).json({ error: 'Dataset not found' });

    const role = await getMemberRole(ds.user_id, req.user.id);
    if (role === 'viewer') return res.status(403).json({ error: 'Viewers cannot modify datasets' });

    const cleanResult = await query(
      `SELECT result_data FROM analysis_results WHERE dataset_id = $1 AND result_type = 'cleaned' ORDER BY created_at DESC LIMIT 1`,
      [ds.id]
    );
    if (cleanResult.rows.length === 0) {
      return res.status(404).json({ error: 'No cleaned copy found. Click Apply first.' });
    }

    const cleaned = cleanResult.rows[0].result_data;
    const source = await materialize(cleaned.storageKey, cleaned.filePath);
    let newStorageKey = cleaned.storageKey;
    let newFilePath = cleaned.filePath;
    let newSize = ds.file_size;

    try {
      const buffer = cleaned.storageKey
        ? await readBuffer(cleaned.storageKey)
        : require('fs').readFileSync(source.path);
      newSize = buffer.length;
      newStorageKey = createObjectKey(ds.user_id, ds.name || `dataset.${ds.format || 'csv'}`, 'datasets');
      const stored = await putBuffer(buffer, newStorageKey);
      newFilePath = stored.path || newStorageKey;

      const previousStorageKey = ds.storage_key;

      await query(
        `UPDATE datasets SET file_path = $1, storage_key = $2, file_size = $3, updated_at = NOW() WHERE id = $4`,
        [newFilePath, newStorageKey, newSize, ds.id]
      );

      // Re-materialize if needed and run fresh analysis synchronously so UI sees updated stats immediately
      const analysisSource = await materialize(newStorageKey, newFilePath);
      let analysis;
      try {
        analysis = await analyzeDataset(ds.id, analysisSource.path, ds.format || 'csv', null);
      } finally {
        if (analysisSource.temporary) await deleteTemporaryFile(analysisSource.path);
      }

      if (previousStorageKey && previousStorageKey !== newStorageKey) {
        try { await deleteObject(previousStorageKey); } catch { /* best-effort */ }
      }

      const updatedDsRes = await query(
        `SELECT id, name, file_size, format, rows_count, columns_count, status, health_score, created_at, is_demo
         FROM datasets WHERE id = $1`,
        [ds.id]
      );
      const d = updatedDsRes.rows[0];
      res.json({
        message: 'Cleaned dataset is now active across all analysis views.',
        dataset: {
          id: d.id,
          name: d.name,
          size: parseInt(d.file_size),
          rows: d.rows_count || 0,
          columns: d.columns_count || 0,
          uploadedAt: d.created_at,
          status: d.status,
          healthScore: d.health_score || 0,
          format: d.format,
          isDemo: d.is_demo || false,
        },
        healthScore: analysis?.quality?.healthScore ?? d.health_score,
      });
    } finally {
      if (source.temporary) await deleteTemporaryFile(source.path);
    }
  } catch (err) { next(err); }
}

module.exports = { previewClean, applyClean, recommendClean, promoteClean };