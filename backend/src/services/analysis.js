const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const FormData = require('form-data');
const { query } = require('../db');
const { createNotification } = require('./notifications');
const { provider, putFile, putBuffer, createObjectKey, deleteObject, deleteTemporaryFile } = require('./storage');
const { acquireAnalysisSlot, validateShape } = require('./resourceLimits');

const PYTHON_URL = (process.env.PYTHON_SERVICE_URL || 'https://uda-python-service.onrender.com').replace(/\/+$/, '');
const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false });

function isTransientPythonError(error) {
  return [
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'TimeoutError',
  ].includes(error?.code) || error?.name === 'TimeoutError' || error?.message?.includes('timeout') || error?.message?.includes('ECONNRESET');
}

function isTransientPythonStatus(status) {
  return [429, 502, 503, 504].includes(status);
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getFormDataLength(form) {
  return new Promise((resolve, reject) => {
    form.getLength((error, length) => {
      if (error) reject(error);
      else resolve(length);
    });
  });
}

async function warmPythonService(requestId) {
  const startedAt = Date.now();
  const isHttps = PYTHON_URL.startsWith('https://');
  const response = await fetch(`${PYTHON_URL}/health`, {
    headers: requestId ? { 'x-request-id': requestId } : {},
    agent: isHttps ? httpsAgent : httpAgent,
    signal: AbortSignal.timeout(65000),
  });
  if (!response.ok) {
    const error = new Error(`Python health check failed: ${response.status}`);
    error.status = response.status;
    if (response.status === 429) {
      const retryAfter = parseInt(response.headers.get('retry-after'), 10);
      if (retryAfter > 0) error.retryAfter = retryAfter;
    }
    throw error;
  }
  console.log(`[${requestId || 'no-request-id'}] [PythonService] HEALTHY (${Date.now() - startedAt}ms)`);
}

/**
 * Auto-Wake & Retry wrapper for calling python service endpoints.
 * Handles Render cold starts (40-50s) with 3 max attempts and 15s delay between retries.
 */
async function callPythonWithWakeup(endpoint, options = {}) {
  const maxAttempts = 3;
  const retryDelay = 15000;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const isHttps = PYTHON_URL.startsWith('https://');
      const response = await fetch(`${PYTHON_URL}${endpoint}`, {
        ...options,
        agent: isHttps ? httpsAgent : httpAgent,
        signal: AbortSignal.timeout(65000),
      });

      if (!response.ok) {
        const text = await response.text();
        const error = new Error(`Python service error: ${response.status} - ${text}`);
        error.status = response.status;
        if (response.status === 429) {
          const retryAfter = parseInt(response.headers.get('retry-after'), 10);
          if (retryAfter > 0) error.retryAfter = retryAfter;
        }
        throw error;
      }

      return await response.json();
    } catch (error) {
      lastError = error;
      const isTransient = isTransientPythonError(error) || isTransientPythonStatus(error.status);
      const shouldRetry = attempt < maxAttempts && isTransient;

      if (!shouldRetry) throw error;

      const waitMs = (error.status === 429 && error.retryAfter)
        ? Math.min(error.retryAfter * 1000, 60000)
        : retryDelay;

      console.warn(
        `Python service request ${endpoint} failed (attempt ${attempt}/${maxAttempts}; ECONNRESET/Timeout/ColdStart: ${error.message}). Waiting ${waitMs}ms before retry...`
      );
      await wait(waitMs);
    }
  }

  throw lastError;
}

async function callPython(endpoint, filePath, fields, options = {}) {
  const maxAttempts = 3;
  const retryDelay = 15000;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath));

    for (const [key, value] of Object.entries(fields)) {
      form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
    }

    try {
      try {
        await warmPythonService(options.requestId);
      } catch (warmErr) {
        console.warn(`[PythonService] warm-up failed, proceeding to direct request: ${warmErr.message}`);
      }

      const formLength = await getFormDataLength(form);
      const requestHeaders = {
        ...form.getHeaders(),
        'Content-Length': String(formLength),
        ...(options.requestId ? { 'x-request-id': options.requestId } : {}),
        ...(process.env.PYTHON_SERVICE_TOKEN ? { 'x-internal-service-token': process.env.PYTHON_SERVICE_TOKEN } : {}),
      };

      return await callPythonWithWakeup(endpoint, {
        method: 'POST',
        headers: requestHeaders,
        body: form,
      });
    } catch (error) {
      lastError = error;
      const shouldRetry = attempt < maxAttempts
        && (isTransientPythonError(error) || isTransientPythonStatus(error.status));

      if (!shouldRetry) throw error;

      const waitMs = (error.status === 429 && error.retryAfter)
        ? Math.min(error.retryAfter * 1000, 60000)
        : retryDelay;

      console.warn(
        `Python service multipart request ${endpoint} failed (attempt ${attempt}/${maxAttempts}); retrying in ${waitMs}ms:`,
        error.message
      );
      await wait(waitMs);
    }
  }

  throw lastError;
}

async function analyzeDataset(datasetId, filePath, format, storageKey) {
  let releaseSlot = () => {};
  try {
    releaseSlot = acquireAnalysisSlot();
    console.log(`Starting analysis for dataset ${datasetId}`);

    await query('UPDATE datasets SET status = $1 WHERE id = $2', ['processing', datasetId]);

    // Call Python microservice for full analysis
    const result = await callPython('/analyze', filePath, { format, datasetId });
    validateShape(result.summary?.rowCount, result.summary?.columnCount);

    // Replace previous analysis snapshots so re-analysis (promote/sync) stays fresh
    await query(
      `DELETE FROM analysis_results WHERE dataset_id = $1 AND result_type IN ('summary', 'quality', 'visualization', 'insights')`,
      [datasetId]
    );

    // Store summary
    await query(
      `INSERT INTO analysis_results (dataset_id, result_type, result_data) VALUES ($1, 'summary', $2)`,
      [datasetId, JSON.stringify(result.summary)]
    );

    // Store quality
    await query(
      `INSERT INTO analysis_results (dataset_id, result_type, result_data) VALUES ($1, 'quality', $2)`,
      [datasetId, JSON.stringify(result.quality)]
    );

    // Store visualization data
    await query(
      `INSERT INTO analysis_results (dataset_id, result_type, result_data) VALUES ($1, 'visualization', $2)`,
      [datasetId, JSON.stringify(result.visualization)]
    );

    // Update dataset metadata
    await query(
      `UPDATE datasets SET
         rows_count = $1,
         columns_count = $2,
         health_score = $3,
         status = 'ready',
         updated_at = NOW()
       WHERE id = $4`,
      [result.summary.rowCount, result.summary.columnCount, result.quality.healthScore, datasetId]
    );

    const owner = await query('SELECT user_id, name FROM datasets WHERE id = $1', [datasetId]);
    await createNotification({
      userId: owner.rows[0]?.user_id,
      title: 'Analysis complete',
      message: `${owner.rows[0]?.name || 'Your dataset'} has been analyzed and is ready to explore.`,
      type: 'success',
      eventKey: `dataset:analysis-ready:${datasetId}`,
    });

    console.log(`Analysis complete for dataset ${datasetId}`);
    return result;
  } catch (err) {
    console.error(`Analysis failed for dataset ${datasetId}:`, err.message);
    await query('UPDATE datasets SET status = $1 WHERE id = $2', ['error', datasetId]);
    const owner = await query('SELECT user_id, name FROM datasets WHERE id = $1', [datasetId]);
    await createNotification({
      userId: owner.rows[0]?.user_id,
      title: 'Analysis failed',
      message: `${owner.rows[0]?.name || 'Your dataset'} could not be analyzed. Please check the file and try again.`,
      type: 'error',
      eventKey: `dataset:analysis-failed:${datasetId}`,
    });
    throw err;
  } finally {
    releaseSlot();
    if (provider === 's3' && storageKey) await deleteTemporaryFile(filePath);
  }
}

async function cleanDataset(datasetId, filePath, operations, options = {}) {
  let releaseSlot = () => {};
  try {
    releaseSlot = acquireAnalysisSlot();
    const result = await callPython('/clean', filePath, {
      operations,
      datasetId,
      format: path.extname(filePath).slice(1) || 'csv',
    }, options);
    if (result.cleanedDataBase64) {
      const format = result.cleanedFormat || path.extname(filePath).slice(1) || 'csv';
      const buffer = Buffer.from(result.cleanedDataBase64, 'base64');
      const storageKey = createObjectKey(datasetId, `cleaned.${format}`, 'cleaned');
      const stored = await putBuffer(buffer, storageKey);
      result.cleanedStorageKey = storageKey;
      result.cleanedFilePath = stored.path || storageKey;
      delete result.cleanedDataBase64;
    } else if (result.cleanedFilePath && fs.existsSync(result.cleanedFilePath)) {
      const temporaryPath = result.cleanedFilePath;
      const storageKey = createObjectKey(datasetId, temporaryPath, 'cleaned');
      const stored = await putFile(temporaryPath, storageKey);
      result.cleanedStorageKey = storageKey;
      result.cleanedFilePath = stored.path || storageKey;
      await deleteTemporaryFile(temporaryPath);
    }
    return result;
  } finally {
    releaseSlot();
  }
}

async function generateInsights(datasetId, filePath, summaryData) {
  const releaseSlot = acquireAnalysisSlot();
  try {
    return await callPython('/insights', filePath, { summaryData, datasetId });
  } finally {
    releaseSlot();
  }
}

async function queryDataset(datasetId, filePath, querySpec, options = {}) {
  const releaseSlot = acquireAnalysisSlot();
  try {
    return await callPython('/query', filePath, {
      querySpec,
      datasetId,
      format: options.format || path.extname(filePath).slice(1) || 'csv',
    }, options);
  } finally {
    releaseSlot();
  }
}

async function forecastDataset(filePath, format, params, options = {}) {
  const releaseSlot = acquireAnalysisSlot();
  try {
    return await callPython('/forecast', filePath, {
      format: format || path.extname(filePath).slice(1) || 'csv',
      dateColumn: params.dateColumn,
      valueColumn: params.valueColumn,
      periods: String(params.periods || 6),
      agg: params.agg || 'sum',
      freq: params.freq || 'auto',
    }, options);
  } finally {
    releaseSlot();
  }
}

async function compareDatasets(fileA, formatA, nameA, fileB, formatB, nameB, options = {}) {
  const releaseSlot = acquireAnalysisSlot();
  const maxAttempts = 3;
  const retryDelay = 15000;
  let lastError;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const form = new FormData();
      form.append('fileA', fs.createReadStream(fileA));
      form.append('fileB', fs.createReadStream(fileB));
      form.append('formatA', formatA || path.extname(fileA).slice(1) || 'csv');
      form.append('formatB', formatB || path.extname(fileB).slice(1) || 'csv');
      form.append('nameA', nameA || 'Dataset A');
      form.append('nameB', nameB || 'Dataset B');

      try {
        try {
          await warmPythonService(options.requestId);
        } catch (warmErr) {
          console.warn(`[PythonService] warm-up failed before /compare: ${warmErr.message}`);
        }
        const formLength = await getFormDataLength(form);
        return await callPythonWithWakeup('/compare', {
          method: 'POST',
          headers: {
            ...form.getHeaders(),
            'Content-Length': String(formLength),
            ...(options.requestId ? { 'x-request-id': options.requestId } : {}),
            ...(process.env.PYTHON_SERVICE_TOKEN ? { 'x-internal-service-token': process.env.PYTHON_SERVICE_TOKEN } : {}),
          },
          body: form,
        });
      } catch (error) {
        lastError = error;
        const shouldRetry = attempt < maxAttempts
          && (isTransientPythonError(error) || isTransientPythonStatus(error.status));
        if (!shouldRetry) throw error;
        await wait(retryDelay);
      }
    }
    throw lastError;
  } finally {
    releaseSlot();
  }
}

module.exports = {
  analyzeDataset,
  cleanDataset,
  generateInsights,
  queryDataset,
  forecastDataset,
  compareDatasets,
};
